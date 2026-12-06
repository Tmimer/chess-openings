/**
 * OpeningTree-style Full-History Personal Game Indexer & Personal-Biased "Anti-Dry"
 * Venom Recommender Engine (`src/core/personalBookEngine.ts`).
 *
 * Responsibilities:
 *  1. Chess.com Sequential Archive Streamer (`streamChessComArchives`):
 *     - Fetches `https://api.chess.com/pub/player/{username}/games/archives`.
 *     - Iterates monthly URLs strictly sequentially (newest to oldest, 1 request at a time,
 *       250ms polite delay, exponential backoff on HTTP 429).
 *     - Skips any archive URL whose `YYYY/MM` is in `personalBook.sealedArchiveMonths`, and
 *       marks any completed month strictly before the current calendar month as sealed.
 *  2. Lichess NDJSON Streamer (`streamLichessPersonalGames`):
 *     - Streams `https://lichess.org/api/games/user/{username}?moves=true&opening=true&since=${lastSyncedTimestampMs}`
 *       with `Accept: application/x-ndjson` using `ReadableStream` line-by-line parsing.
 *  3. Anti-Dry Sharpness & Opponent Fragility Cliff (`computeSharpnessAndCliff`):
 *     - Uses Stockfish `MultiPV 3` evaluations (`|PV[1] - PV[2]|` and `|PV[1] - PV[3]|`),
 *       decisiveness (`1 - drawRate`), and board tension/pawn symmetry to compute
 *       `{ sharpnessIndex, opponentCliffCp, isDry }`.
 *  4. Personal Book Scanner (`scanPersonalBookForVenomTasks`):
 *     - Walks positions with `totalGames >= 5` and detects `win-rate-leak`, `dry-habit-upgrade`,
 *       and `unpunished-opponent-mistake`, ranked by `gamesReached * venomScore`.
 */
import { Chess, SQUARES } from 'chess.js';
import type { Square } from 'chess.js';
import {
  createEmptyPersonalBook,
  indexGameIntoBook,
  indexGameIntoPersonalBooks,
  indexGamesBatch,
  MAX_OPENING_PLIES,
} from '../workers/pgnIndexer.worker';
import type {
  BookSide,
  ChessComArchiveGame,
  DualPersonalBooks,
  GameRoutingOptions,
  IndexableGameInput,
  IndexingProgress,
  LichessNdjsonGame,
} from '../workers/pgnIndexer.worker';
import { applyIndexedBooks, inlineGameIndexer } from './gameIndexer';
import type { GameBatchIndexer, GameIndexSession } from './gameIndexer';
import {
  computeEffectiveMinGames,
  computeGatedWinRate,
  computeSurpriseBonus,
  DEFAULT_MIN_CANDIDATE_GAMES,
} from './lichessAutoBuilder';
import type { LichessExplorerMove, LichessExplorerResponse } from './lichessAutoBuilder';
import { buildLichessAuthHeaders, isLichessAuthError } from './lichessToken';
import { synthesizeFallbackExplorerResponse } from './explorerFallback';
import { normalizeFen, STANDARD_START_FEN } from './pgnCompiler';
import type {
  NormalizedFen,
  PersonalBook,
  PersonalMoveStat,
  RepertoireInsightTask,
  VenomConfig,
} from './types';

export {
  createEmptyPersonalBook,
  indexGameIntoBook,
  indexGameIntoPersonalBooks,
  indexGamesBatch,
  MAX_OPENING_PLIES,
};
export type {
  ChessComArchiveGame,
  DualPersonalBooks,
  IndexableGameInput,
  IndexingProgress,
  LichessNdjsonGame,
};

export const CHESSCOM_POLITE_DELAY_MS = 250;
export const CHESSCOM_BASE_BACKOFF_MS = 1_000;
export const MIN_GAMES_FOR_INSIGHT = 5;
export const OPPONENT_MISTAKE_THRESHOLD_CP = 80;

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function clamp01(val: number): number {
  if (Number.isNaN(val) || val <= 0) return 0;
  if (val >= 1) return 1;
  return val;
}

function toFullSixFieldFen(fen: string): string {
  const parts = fen.trim().split(/\s+/);
  if (parts.length === 4) return `${parts.join(' ')} 0 1`;
  return fen.trim();
}

/** Extract `YYYY/MM` from a Chess.com archive URL like `.../games/2026/04`. */
export function extractArchiveYearMonth(archiveUrl: string): string | null {
  const match = /\/(\d{4})\/(\d{2})(?:\/|\?|$)/.exec(archiveUrl.trim());
  if (!match?.[1] || !match?.[2]) return null;
  return `${match[1]}/${match[2]}`;
}

/** Format a Date as `YYYY/MM` in UTC for sealed-archive comparisons. */
export function formatYearMonthUtc(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${y}/${m}`;
}

function resolveTargetBooks(
  target: PersonalBook | DualPersonalBooks,
): { list: PersonalBook[]; dual: DualPersonalBooks } {
  if ('color' in target) {
    return {
      list: [target],
      dual: target.color === 'w' ? { white: target } : { black: target },
    };
  }
  const list: PersonalBook[] = [];
  if (target.white) list.push(target.white);
  if (target.black) list.push(target.black);
  return { list, dual: target };
}

/* -------------------------------------------------------------------------- */
/* Step 2.1: Chess.com Sequential Archive Streamer                            */
/* -------------------------------------------------------------------------- */

export interface ChessComStreamerOptions {
  /** Player's Chess.com username. */
  username?: string;
  /** Target `PersonalBook` or `{ white, black }` books to update in-place. */
  book: PersonalBook | DualPersonalBooks;
  /** Injectable `fetch` implementation. Defaults to `globalThis.fetch`. */
  fetchFn?: typeof fetch;
  /** Injectable delay function. Defaults to `setTimeout`-based sleep. */
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Polite delay between monthly archive fetches. Defaults to `250` ms. */
  politeDelayMs?: number;
  /** Base exponential backoff on HTTP 429 (`baseBackoffMs * 2^(attempt - 1)`). Defaults to `1000` ms. */
  baseBackoffMs?: number;
  /** Maximum retries on HTTP 429 per request. Defaults to `4`. */
  maxRetries?: number;
  /** Current clock used to determine whether an archive month is strictly before the current month. */
  now?: Date;
  /** Maximum plies per game to index. Defaults to `30`. */
  maxPlies?: number;
  /** Live progress callback invoked as monthly archives complete. */
  onProgress?: (progress: IndexingProgress) => void;
  /** Optional AbortSignal. */
  signal?: AbortSignal;
  /** Game indexer (defaults to the synchronous inline indexer; pass a worker indexer in browsers). */
  indexer?: GameBatchIndexer;
}

function bookSide(book: PersonalBook): BookSide {
  return book.color === 'w' ? 'white' : 'black';
}

/**
 * Run `body` with an indexing session, then always apply the session's final book state to
 * `dual` (also after errors/aborts, so partial progress is kept). Errors from `body` win.
 */
async function withIndexSession<T>(
  indexer: GameBatchIndexer,
  dual: DualPersonalBooks,
  body: (session: GameIndexSession) => Promise<T>,
): Promise<T> {
  const session = indexer.begin(dual);
  let result: T;
  try {
    result = await body(session);
  } catch (err) {
    try {
      applyIndexedBooks(dual, await session.finish());
    } catch {
      // Keep the original error.
    }
    throw err;
  }
  applyIndexedBooks(dual, await session.finish());
  return result;
}

async function fetchWithExponentialBackoff(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>,
  baseBackoffMs: number,
  maxRetries: number,
  signal?: AbortSignal,
): Promise<Response> {
  let attempt = 0;
  for (;;) {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const res = await fetchFn(url, { ...init, signal });
    if (res.status === 429) {
      attempt += 1;
      if (attempt > maxRetries) {
        throw new Error(`HTTP 429 rate limit exceeded for ${url} after ${maxRetries} retries`);
      }
      const backoff = baseBackoffMs * Math.pow(2, attempt - 1);
      await sleepFn(backoff, signal);
      continue;
    }
    if (!res.ok) {
      throw new Error(`Request to ${url} failed with HTTP ${res.status}`);
    }
    return res;
  }
}

/**
 * Fetch and index a player's Chess.com archives strictly sequentially (newest month to oldest).
 *
 * - Skips any monthly URL whose `YYYY/MM` is already in `personalBook.sealedArchiveMonths`.
 * - Waits `250ms` (`politeDelayMs`) between sequential monthly requests.
 * - Uses exponential backoff on HTTP `429`.
 * - Marks any indexed month strictly before the current calendar month (`YYYY/MM < currentMonth`)
 *   as sealed in `sealedArchiveMonths`.
 */
export async function streamChessComArchives(
  options: ChessComStreamerOptions,
): Promise<PersonalBook | DualPersonalBooks> {
  const { list: books, dual } = resolveTargetBooks(options.book);
  const primaryBook = books[0];
  if (!primaryBook) {
    throw new Error('streamChessComArchives requires at least one PersonalBook');
  }

  const username = (options.username ?? primaryBook.username).trim().toLowerCase();
  const fetchFn = options.fetchFn ?? ((...args) => globalThis.fetch(...args));
  const sleepFn = options.sleepFn ?? defaultSleep;
  const politeDelayMs = options.politeDelayMs ?? CHESSCOM_POLITE_DELAY_MS;
  const baseBackoffMs = options.baseBackoffMs ?? CHESSCOM_BASE_BACKOFF_MS;
  const maxRetries = options.maxRetries ?? 4;
  const currentYearMonth = formatYearMonthUtc(options.now ?? new Date());
  const maxPlies = options.maxPlies ?? MAX_OPENING_PLIES;

  const archivesEndpoint = `https://api.chess.com/pub/player/${encodeURIComponent(username)}/games/archives`;
  const archivesRes = await fetchWithExponentialBackoff(
    archivesEndpoint,
    { method: 'GET', headers: { Accept: 'application/json' } },
    fetchFn,
    sleepFn,
    baseBackoffMs,
    maxRetries,
    options.signal,
  );

  const archivesJson = (await archivesRes.json()) as { archives?: string[] };
  const rawArchives = Array.isArray(archivesJson.archives) ? archivesJson.archives : [];

  // Books needing a month: each book seals months independently (e.g. a White book synced
  // before the Black one existed), so a month is fetched if ANY book still needs it and is
  // indexed only into the books that do (no double counting).
  const booksNeeding = (yearMonth: string) =>
    yearMonth ? books.filter((b) => !b.sealedArchiveMonths.includes(yearMonth)) : books;

  // Sort newest month to oldest, then filter out months already sealed in every book
  const orderedArchives = rawArchives
    .map((url) => ({
      url,
      yearMonth: extractArchiveYearMonth(url) ?? '',
    }))
    .sort((a, b) => b.yearMonth.localeCompare(a.yearMonth))
    .filter((entry) => booksNeeding(entry.yearMonth).length > 0);

  const totalMonths = orderedArchives.length;
  let monthsCompleted = 0;

  await withIndexSession(options.indexer ?? inlineGameIndexer, dual, async (session) => {
    for (let i = 0; i < orderedArchives.length; i++) {
      const entry = orderedArchives[i]!;
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
      }

      // Polite 250ms delay between monthly archive fetches
      if (i > 0 && politeDelayMs > 0) {
        await sleepFn(politeDelayMs, options.signal);
      }

      const monthRes = await fetchWithExponentialBackoff(
        entry.url,
        { method: 'GET', headers: { Accept: 'application/json' } },
        fetchFn,
        sleepFn,
        baseBackoffMs,
        maxRetries,
        options.signal,
      );

      const monthData = (await monthRes.json()) as { games?: ChessComArchiveGame[] };
      const games = Array.isArray(monthData.games) ? monthData.games : [];

      const needing = booksNeeding(entry.yearMonth);
      const gamesIndexed = await session.indexBatch(games, maxPlies, {
        sides: needing.map(bookSide),
      });

      // Seal any month strictly before the current calendar month
      if (entry.yearMonth && entry.yearMonth < currentYearMonth) {
        for (const b of needing) {
          b.sealedArchiveMonths.push(entry.yearMonth);
        }
      }

      monthsCompleted += 1;
      options.onProgress?.({
        monthsCompleted,
        totalMonths,
        gamesIndexed,
      });
    }
  });

  const nowMs = (options.now ?? new Date()).getTime();
  for (const b of books) {
    if (nowMs > b.lastSyncedTimestampMs) {
      b.lastSyncedTimestampMs = nowMs;
    }
  }

  return options.book;
}

/* -------------------------------------------------------------------------- */
/* Step 2.2: Lichess NDJSON Streamer                                          */
/* -------------------------------------------------------------------------- */

export interface LichessStreamerOptions {
  /** Player's Lichess username. */
  username?: string;
  /** Target `PersonalBook` or `{ white, black }` books to update in-place. */
  book: PersonalBook | DualPersonalBooks;
  /** Override `since` epoch ms (defaults to `book.lastSyncedTimestampMs`). */
  sinceMs?: number;
  /** Injectable `fetch` implementation. Defaults to `globalThis.fetch`. */
  fetchFn?: typeof fetch;
  /** Maximum plies per game to index. Defaults to `30`. */
  maxPlies?: number;
  /** Live progress callback invoked as NDJSON games are indexed. */
  onProgress?: (progress: IndexingProgress) => void;
  /** Optional Lichess personal API token. */
  token?: string;
  /** Optional AbortSignal. */
  signal?: AbortSignal;
  /** Game indexer (defaults to the synchronous inline indexer; pass a worker indexer in browsers). */
  indexer?: GameBatchIndexer;
  /** NDJSON games per indexer batch (default 200). */
  batchSize?: number;
}

/**
 * Stream a player's Lichess games incrementally from:
 * `https://lichess.org/api/games/user/{username}?moves=true&opening=true&since=${lastSyncedTimestampMs}`
 * with `Accept: application/x-ndjson` using `ReadableStream` line-by-line parsing.
 */
export async function streamLichessPersonalGames(
  options: LichessStreamerOptions,
): Promise<PersonalBook | DualPersonalBooks> {
  const { list: books, dual } = resolveTargetBooks(options.book);
  const primaryBook = books[0];
  if (!primaryBook) {
    throw new Error('streamLichessPersonalGames requires at least one PersonalBook');
  }

  const username = (options.username ?? primaryBook.username).trim();
  // One request for both colors: start from the least recently synced book. A book that is
  // further ahead skips games it already has (per-book threshold), so nothing is counted twice.
  const sinceMs =
    options.sinceMs ?? Math.min(...books.map((b) => b.lastSyncedTimestampMs ?? 0));
  const minPlayedAtMs: Partial<Record<BookSide, number>> = {};
  for (const b of books) {
    if (b.lastSyncedTimestampMs > sinceMs) minPlayedAtMs[bookSide(b)] = b.lastSyncedTimestampMs;
  }
  const routing: GameRoutingOptions = Object.keys(minPlayedAtMs).length > 0 ? { minPlayedAtMs } : {};
  const fetchFn = options.fetchFn ?? ((...args) => globalThis.fetch(...args));
  const maxPlies = options.maxPlies ?? MAX_OPENING_PLIES;
  const batchSize = Math.max(1, options.batchSize ?? 200);

  const url = `https://lichess.org/api/games/user/${encodeURIComponent(username)}?moves=true&opening=true&since=${sinceMs}`;
  const response = await fetchFn(url, {
    method: 'GET',
    headers: buildLichessAuthHeaders(options.token, undefined, {
      Accept: 'application/x-ndjson',
    }),
    signal: options.signal,
  });

  if (!response.ok) {
    throw new Error(`Lichess NDJSON stream failed with HTTP ${response.status}`);
  }

  await withIndexSession(options.indexer ?? inlineGameIndexer, dual, async (session) => {
    let pendingLines: string[] = [];
    const flush = async () => {
      if (pendingLines.length === 0) return;
      const batch = pendingLines;
      pendingLines = [];
      const gamesIndexed = await session.indexBatch(batch, maxPlies, routing);
      options.onProgress?.({
        monthsCompleted: 1,
        totalMonths: 1,
        gamesIndexed,
      });
    };
    const processLine = async (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      pendingLines.push(trimmed);
      if (pendingLines.length >= batchSize) await flush();
    };

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      for (;;) {
        if (options.signal?.aborted) {
          throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx >= 0) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          await processLine(line);
          newlineIdx = buffer.indexOf('\n');
        }
        // Keep the progress bar moving between full batches on slow streams.
        await flush();
      }

      buffer += decoder.decode();
      if (buffer.trim().length > 0) {
        for (const line of buffer.split(/\r?\n/)) {
          await processLine(line);
        }
      }
    } else {
      const fullText = await response.text();
      for (const line of fullText.split(/\r?\n/)) {
        await processLine(line);
      }
    }
    await flush();
  });

  return options.book;
}

/* -------------------------------------------------------------------------- */
/* Step 3.1: Anti-Dry Sharpness & Opponent Fragility Cliff                    */
/* -------------------------------------------------------------------------- */

export interface SharpnessAndCliffResult {
  sharpnessIndex: number;
  opponentCliffCp: number;
  isDry: boolean;
}

/**
 * Inspect pawn symmetry and piece/pawn tension on `fen`.
 */
export function analyzePositionSymmetryAndTension(fen: string): {
  isSymmetricalPawns: boolean;
  tensionScore: number;
} {
  let chess: Chess;
  try {
    chess = new Chess(toFullSixFieldFen(fen));
  } catch {
    return { isSymmetricalPawns: false, tensionScore: 0.3 };
  }

  const whitePawnsPerFile = [0, 0, 0, 0, 0, 0, 0, 0];
  const blackPawnsPerFile = [0, 0, 0, 0, 0, 0, 0, 0];
  const whitePawnRanks: number[][] = Array.from({ length: 8 }, () => []);
  const blackPawnRanks: number[][] = Array.from({ length: 8 }, () => []);

  for (const sq of SQUARES) {
    const piece = chess.get(sq as Square);
    if (!piece || piece.type !== 'p') continue;
    const fileIdx = sq.charCodeAt(0) - 'a'.charCodeAt(0);
    const rankNum = Number(sq[1]);
    if (piece.color === 'w') {
      whitePawnsPerFile[fileIdx] = (whitePawnsPerFile[fileIdx] ?? 0) + 1;
      whitePawnRanks[fileIdx]?.push(rankNum);
    } else {
      blackPawnsPerFile[fileIdx] = (blackPawnsPerFile[fileIdx] ?? 0) + 1;
      blackPawnRanks[fileIdx]?.push(9 - rankNum);
    }
  }

  let matchingFiles = 0;
  for (let f = 0; f < 8; f++) {
    if (whitePawnsPerFile[f] === blackPawnsPerFile[f]) {
      matchingFiles += 1;
    }
  }

  const legalMoves = chess.moves({ verbose: true });
  const captureCount = legalMoves.filter((m) => m.captured !== undefined).length;
  const pawnCaptureCount = legalMoves.filter(
    (m) => m.piece === 'p' && m.captured !== undefined,
  ).length;

  // Pawn structure is symmetrical if files match and there is no active pawn capture tension
  const isSymmetricalPawns = matchingFiles === 8 && pawnCaptureCount === 0;
  const tensionScore = clamp01(captureCount / 4 + (8 - matchingFiles) * 0.12);

  return { isSymmetricalPawns, tensionScore };
}

/**
 * Compute Anti-Dry Sharpness and Opponent Fragility Cliff from Stockfish `MultiPV 3`
 * evaluations after a candidate move.
 *
 * - Measures the **Opponent Fragility Cliff** (`|PV[1] - PV[2]|` and `|PV[1] - PV[3]|`
 *   from the opponent's perspective—high cliff means the opponent has only 1 surviving
 *   move while natural alternatives lose) combined with low draw rate (`1 - drawRate`)
 *   and board tension.
 * - Marks a line `isDry: true` if `drawRate > 0.45` or `|PV[1] - PV[3]| < 15cp` in a
 *   symmetrical pawn structure.
 */
export function computeSharpnessAndCliff(
  multiPvEvalsCp: number[],
  drawRate: number,
  fen: string,
): SharpnessAndCliffResult {
  const clampedDraw = clamp01(drawRate);
  const decisiveness = clamp01(1 - clampedDraw);

  const pv1 = multiPvEvalsCp[0] ?? 0;
  const pv2 = multiPvEvalsCp[1] ?? pv1;
  const pv3 = multiPvEvalsCp[2] ?? pv2;

  const diff12 = Math.abs(pv1 - pv2);
  const diff13 = Math.abs(pv1 - pv3);

  // Opponent Fragility Cliff combines |PV[1] - PV[2]| and |PV[1] - PV[3]|
  const opponentCliffCp =
    multiPvEvalsCp.length >= 3
      ? Math.round(0.6 * diff12 + 0.4 * diff13)
      : Math.round(diff12);

  const { isSymmetricalPawns, tensionScore } = analyzePositionSymmetryAndTension(fen);

  const isDry = clampedDraw > 0.45 || (diff13 < 15 && isSymmetricalPawns);

  const cliffNorm = clamp01(opponentCliffCp / 120);
  const structureFactor = isSymmetricalPawns ? 0.2 * tensionScore : Math.max(0.5, tensionScore);

  let rawSharpness =
    100 * (0.5 * cliffNorm + 0.35 * decisiveness + 0.15 * structureFactor);
  if (isDry) {
    rawSharpness *= 0.35;
  }

  const sharpnessIndex = Math.max(0, Math.min(100, Number(rawSharpness.toFixed(2))));

  return {
    sharpnessIndex,
    opponentCliffCp,
    isDry,
  };
}

/* -------------------------------------------------------------------------- */
/* Step 3.2: Personal Book Scanner (`scanPersonalBookForVenomTasks`)          */
/* -------------------------------------------------------------------------- */

export interface CandidateStockfishAnalysis {
  /** Stockfish MultiPV 3 evaluations (in cp) after the move is played. */
  multiPvEvalsCp: number[];
  /** Centipawn drop of this candidate relative to the engine's best move in the position. */
  evalDropCp?: number;
  /** Optional evaluation of the position (from side-to-move's perspective) before or after the move. */
  evalCp?: number;
  /** Optional engine best move in UCI notation (for refuting opponent mistakes). */
  bestMoveUci?: string;
  /** Optional engine best move in SAN notation. */
  bestMoveSan?: string;
}

export type FlexibleLichessFetcher =
  | ((fen: NormalizedFen) => Promise<LichessExplorerResponse> | LichessExplorerResponse)
  | { enqueue: (params: { fen: string }) => Promise<LichessExplorerResponse> };

export type FlexibleStockfishEvaluator =
  | ((
      fenAfterOrBefore: NormalizedFen | string,
      moveUci?: string,
      /** For candidate moves: the position before `moveUci`, so `evalDropCp` can be computed. */
      context?: { fenBefore?: NormalizedFen },
    ) =>
      | Promise<CandidateStockfishAnalysis | number[]>
      | CandidateStockfishAnalysis
      | number[])
  | {
      evaluatePosition: (
        fen: string,
      ) => Promise<{
        bestMoveUci: string;
        scoreCp: number;
        lines: Array<{ multipv: number; scoreCp: number; pv: string[] }>;
      }>;
    };

async function queryLichessExplorer(
  fetcher: FlexibleLichessFetcher,
  fen: NormalizedFen,
): Promise<LichessExplorerResponse> {
  if (typeof fetcher === 'function') {
    return await fetcher(fen);
  }
  return await fetcher.enqueue({ fen });
}

/**
 * Normalize any {@link FlexibleStockfishEvaluator} result. `evalDropCp` stays `undefined` when the
 * evaluator did not compute it; the scanner then derives it from `evalCp` (side-to-move score
 * after the move) relative to the best evaluated candidate.
 */
async function evaluateWithStockfish(
  evaluator: FlexibleStockfishEvaluator,
  fenAfterMove: NormalizedFen,
  moveUci?: string,
  fenBefore?: NormalizedFen,
): Promise<CandidateStockfishAnalysis> {
  if (typeof evaluator === 'function') {
    const res = await evaluator(fenAfterMove, moveUci, fenBefore ? { fenBefore } : undefined);
    if (Array.isArray(res)) {
      return { multiPvEvalsCp: res };
    }
    const out: CandidateStockfishAnalysis = { multiPvEvalsCp: res.multiPvEvalsCp ?? [0, 0, 0] };
    if (res.evalDropCp !== undefined) out.evalDropCp = res.evalDropCp;
    if (res.evalCp !== undefined) out.evalCp = res.evalCp;
    if (res.bestMoveUci !== undefined) out.bestMoveUci = res.bestMoveUci;
    if (res.bestMoveSan !== undefined) out.bestMoveSan = res.bestMoveSan;
    return out;
  }

  const uciRes = await evaluator.evaluatePosition(fenAfterMove);
  const multiPvEvalsCp =
    uciRes.lines.length > 0
      ? uciRes.lines.map((l) => l.scoreCp)
      : [uciRes.scoreCp];
  return {
    multiPvEvalsCp,
    evalCp: uciRes.scoreCp,
    bestMoveUci: uciRes.bestMoveUci,
  };
}

function reconstructMoveHistories(
  book: PersonalBook,
): Map<NormalizedFen, string[]> {
  const histories = new Map<NormalizedFen, string[]>();
  const rootFen = normalizeFen(STANDARD_START_FEN);
  if (!book.nodes[rootFen]) return histories;

  histories.set(rootFen, []);
  const queue: NormalizedFen[] = [rootFen];

  while (queue.length > 0) {
    const curFen = queue.shift()!;
    const curNode = book.nodes[curFen];
    if (!curNode) continue;
    const curPath = histories.get(curFen) ?? [];

    const allMoves = [
      ...Object.values(curNode.playerMoves),
      ...Object.values(curNode.opponentMoves),
    ].sort((a, b) => b.games - a.games);

    for (const m of allMoves) {
      if (!histories.has(m.nextFen)) {
        histories.set(m.nextFen, [...curPath, m.san]);
        queue.push(m.nextFen);
      }
    }
  }

  return histories;
}

function resolveMoveOnBoard(
  fenBefore: NormalizedFen,
  rawMove: LichessExplorerMove,
): { uci: string; san: string; nextFen: NormalizedFen } | null {
  let chess: Chess;
  try {
    chess = new Chess(toFullSixFieldFen(fenBefore));
  } catch {
    return null;
  }

  let played = null;
  if (rawMove.san) {
    try {
      played = chess.move(rawMove.san);
    } catch {
      played = null;
    }
  }
  if (!played && rawMove.uci && rawMove.uci.length >= 4) {
    const from = rawMove.uci.slice(0, 2) as Square;
    const to = rawMove.uci.slice(2, 4) as Square;
    const promotion = rawMove.uci.slice(4, 5) || undefined;
    try {
      played = chess.move({ from, to, promotion });
    } catch {
      played = null;
    }
  }
  if (!played) return null;

  return {
    uci: `${played.from}${played.to}${played.promotion ?? ''}`,
    san: played.san,
    nextFen: normalizeFen(chess.fen()),
  };
}

interface EvaluatedCandidate {
  uci: string;
  san: string;
  nextFen: NormalizedFen;
  /** Raw Lichess win rate (display). */
  lichessWinRate: number;
  /** Bayesian/Wilson sample-gated win rate (scoring and comparisons). */
  effectiveWinRate: number;
  drawRate: number;
  pickRate: number;
  evalDropCp: number;
  venomScore: number;
  sharpnessIndex: number;
  opponentCliffCp: number;
  isDry: boolean;
}

/**
 * Compute an Anti-Dry, Sharpness-enhanced Venom Score for a candidate move.
 */
export function computeAntiDryVenomScore(params: {
  winRate: number;
  drawRate: number;
  pickRate: number;
  evalDropCp: number;
  sharpnessIndex: number;
  opponentCliffCp: number;
  isDry: boolean;
  config: VenomConfig;
}): number {
  const {
    winRate,
    drawRate,
    pickRate,
    evalDropCp,
    sharpnessIndex,
    opponentCliffCp,
    isDry,
    config,
  } = params;

  if (evalDropCp > config.maxEvalDropCp) {
    return -1000 - (evalDropCp - config.maxEvalDropCp);
  }

  const decisiveness = clamp01(1 - drawRate);
  const surprise = computeSurpriseBonus(pickRate, config);
  const cliffFactor = clamp01(opponentCliffCp / 120);
  const sharpNorm = clamp01(sharpnessIndex / 100);
  const maxAllowed = Math.max(1, config.maxEvalDropCp);
  const soundnessRatio = 1 - 0.12 * (evalDropCp / maxAllowed);

  let score =
    100 *
    (0.32 * winRate +
      0.22 * (winRate * decisiveness) +
      0.24 * (surprise * winRate * decisiveness) +
      0.22 * (0.5 * sharpNorm + 0.5 * cliffFactor) * winRate) *
    soundnessRatio;

  if (isDry && config.style !== 'solid') {
    score *= 0.55;
  }

  return Math.max(0.01, Number(score.toFixed(4)));
}

export interface ScanPersonalBookOptions {
  /** Fall back to Stockfish MultiPV 3 + PersonalBook when Explorer returns HTTP 401 (default true). */
  fallbackOnAuthError?: boolean;
  /** Invoked once when HTTP 401 triggers Stockfish + PersonalBook fallback. */
  onAuthFallback?: () => void;
}

/**
 * Scan a player's `PersonalBook` at their most-reached positions (`totalGames >= 5`)
 * and generate ranked `RepertoireInsightTask` recommendations:
 *  - `'win-rate-leak'`: `userWinRate < 0.45` when a sound high-Venom upgrade exists.
 *  - `'dry-habit-upgrade'`: user plays a high-draw / flat-MultiPV (`isDry`) move when a sound
 *    high-Venom sharp sideline exists.
 *  - `'unpunished-opponent-mistake'`: opponent frequently plays a move that loses `>= 80cp`
 *    against Stockfish's refutation, which the user missed.
 *
 * Ranked descending by `gamesReached * venomScore`.
 */
export async function scanPersonalBookForVenomTasks(
  personalBook: PersonalBook,
  lichessFetcher: FlexibleLichessFetcher,
  stockfishEvaluator: FlexibleStockfishEvaluator,
  config: VenomConfig,
  options?: ScanPersonalBookOptions,
): Promise<RepertoireInsightTask[]> {
  const histories = reconstructMoveHistories(personalBook);
  const tasks: RepertoireInsightTask[] = [];
  const emittedTaskKeys = new Set<string>();
  const userColor = personalBook.color;
  let authFallbackActive = false;

  // Map each user node FEN to the opponent move that reached it (if any)
  const incomingOpponentMoveByFen = new Map<
    NormalizedFen,
    { parentFen: NormalizedFen; move: PersonalMoveStat }
  >();
  for (const node of Object.values(personalBook.nodes)) {
    if (node.turn !== userColor) {
      for (const oppMove of Object.values(node.opponentMoves)) {
        const existing = incomingOpponentMoveByFen.get(oppMove.nextFen);
        if (!existing || oppMove.games > existing.move.games) {
          incomingOpponentMoveByFen.set(oppMove.nextFen, {
            parentFen: node.fen,
            move: oppMove,
          });
        }
      }
    }
  }

  const candidateNodes = Object.values(personalBook.nodes)
    .filter((node) => node.totalGames >= MIN_GAMES_FOR_INSIGHT)
    .sort((a, b) => b.totalGames - a.totalGames);

  for (const node of candidateNodes) {
    if (node.turn !== userColor) {
      // Check opponent node's frequent opponent replies that might not have a separate node entry
      // or where opponent played a blunder in >= 5 games
      for (const oppMove of Object.values(node.opponentMoves)) {
        if (oppMove.games < MIN_GAMES_FOR_INSIGHT) continue;
        const childNode = personalBook.nodes[oppMove.nextFen];
        if (childNode && childNode.totalGames >= MIN_GAMES_FOR_INSIGHT) {
          // Will be handled when visiting `childNode` directly
          continue;
        }
        await inspectUserNode(
          oppMove.nextFen,
          oppMove.games,
          oppMove.wins / oppMove.games,
          undefined,
          [...(histories.get(node.fen) ?? []), oppMove.san],
          oppMove,
        );
      }
      continue;
    }

    const playerMoves = Object.values(node.playerMoves).sort((a, b) => b.games - a.games);
    const habitMove = playerMoves[0];
    const userWinRate = habitMove
      ? habitMove.wins / Math.max(1, habitMove.games)
      : node.wins / Math.max(1, node.totalGames);
    const incomingOpp = incomingOpponentMoveByFen.get(node.fen)?.move;

    await inspectUserNode(
      node.fen,
      node.totalGames,
      userWinRate,
      habitMove,
      histories.get(node.fen) ?? [],
      incomingOpp,
    );
  }

  async function inspectUserNode(
    fen: NormalizedFen,
    gamesReached: number,
    userWinRate: number,
    habitMove: PersonalMoveStat | undefined,
    moveHistorySan: string[],
    incomingOpponentMove: PersonalMoveStat | undefined,
  ): Promise<void> {
    let explorerRes: LichessExplorerResponse;
    if (authFallbackActive) {
      explorerRes = await synthesizeFallbackExplorerResponse({ fen, personalBook });
    } else {
      try {
        explorerRes = await queryLichessExplorer(lichessFetcher, fen);
      } catch (err) {
        if (isLichessAuthError(err) && options?.fallbackOnAuthError !== false) {
          authFallbackActive = true;
          options?.onAuthFallback?.();
          explorerRes = await synthesizeFallbackExplorerResponse({ fen, personalBook });
        } else {
          throw err;
        }
      }
    }
    const totalFromMoves = explorerRes.moves.reduce(
      (sum, m) => sum + (m.white ?? 0) + (m.draws ?? 0) + (m.black ?? 0),
      0,
    );
    const totalPosGames = Math.max(
      1,
      totalFromMoves,
      (explorerRes.white ?? 0) + (explorerRes.draws ?? 0) + (explorerRes.black ?? 0),
    );

    // Same sample-size gate as the Auto-Builder, scaled by ply depth from the start position.
    const minReqGames = computeEffectiveMinGames(
      config.minCandidateGames ?? DEFAULT_MIN_CANDIDATE_GAMES,
      moveHistorySan.length,
    );

    // Pass 1: gather explorer stats + Stockfish data for every sample-qualified candidate.
    const gathered: Array<{
      raw: LichessExplorerMove;
      resolved: { uci: string; san: string; nextFen: NormalizedFen };
      gameCount: number;
      wins: number;
      sf: CandidateStockfishAnalysis;
    }> = [];
    for (const raw of explorerRes.moves) {
      const gameCount = (raw.white ?? 0) + (raw.draws ?? 0) + (raw.black ?? 0);
      if (gameCount <= 0 || gameCount < minReqGames) continue;

      const resolved = resolveMoveOnBoard(fen, raw);
      if (!resolved) continue;

      const wins = userColor === 'w' ? raw.white : raw.black;
      const sf = await evaluateWithStockfish(stockfishEvaluator, resolved.nextFen, resolved.uci, fen);
      gathered.push({ raw, resolved, gameCount, wins, sf });
    }

    // Mover's score after each candidate (`evalCp` is from the opponent's side to move).
    const moverScores = gathered
      .map((g) => (g.sf.evalCp !== undefined ? -g.sf.evalCp : undefined))
      .filter((v): v is number => v !== undefined);
    const bestMoverCp = moverScores.length > 0 ? Math.max(...moverScores) : undefined;
    const deriveDropCp = (sf: CandidateStockfishAnalysis): number | undefined =>
      sf.evalDropCp ??
      (bestMoverCp !== undefined && sf.evalCp !== undefined
        ? Math.max(0, Math.round(bestMoverCp + sf.evalCp))
        : undefined);

    // Pass 2: score with real eval drop and the Bayesian/Wilson gated win rate.
    const evaluatedCandidates: EvaluatedCandidate[] = [];
    for (const { raw, resolved, gameCount, wins, sf } of gathered) {
      const lichessWinRate = wins / gameCount;
      const drawRate = raw.draws / gameCount;
      const pickRate = gameCount / totalPosGames;
      const evalDropCp = deriveDropCp(sf) ?? raw.evalLossCp ?? 0;
      const { effectiveWinRate, sampleBonus } = computeGatedWinRate({
        wins,
        moveGames: gameCount,
        parentGames: totalPosGames,
        minReqGames,
      });

      const { sharpnessIndex, opponentCliffCp, isDry } = computeSharpnessAndCliff(
        sf.multiPvEvalsCp,
        drawRate,
        resolved.nextFen,
      );

      const baseScore = computeAntiDryVenomScore({
        winRate: effectiveWinRate,
        drawRate,
        pickRate,
        evalDropCp,
        sharpnessIndex,
        opponentCliffCp,
        isDry,
        config,
      });
      const venomScore =
        baseScore > 0 ? Number((baseScore * (0.8 + 0.2 * sampleBonus)).toFixed(4)) : baseScore;

      evaluatedCandidates.push({
        uci: resolved.uci,
        san: resolved.san,
        nextFen: resolved.nextFen,
        lichessWinRate,
        effectiveWinRate,
        drawRate,
        pickRate,
        evalDropCp,
        venomScore,
        sharpnessIndex,
        opponentCliffCp,
        isDry,
      });
    }

    const soundCandidates = evaluatedCandidates
      .filter((c) => c.evalDropCp <= config.maxEvalDropCp && c.venomScore > 0)
      .sort((a, b) => b.venomScore - a.venomScore);

    if (soundCandidates.length === 0) return;

    const habitEvaluated = habitMove
      ? evaluatedCandidates.find(
          (c) => c.uci === habitMove.uci || c.san === habitMove.san,
        )
      : undefined;

    // Also evaluate the habit move directly if it wasn't in Lichess Explorer's top moves
    let habitIsDry = false;
    let habitEvalDropCp = habitEvaluated?.evalDropCp ?? 0;
    if (habitEvaluated) {
      const personalDrawRate = habitMove
        ? habitMove.draws / Math.max(1, habitMove.games)
        : 0;
      habitIsDry =
        habitEvaluated.isDry ||
        habitEvaluated.drawRate > 0.45 ||
        personalDrawRate > 0.45;
    } else if (habitMove) {
      const personalDrawRate = habitMove.draws / Math.max(1, habitMove.games);
      const sfHabit = await evaluateWithStockfish(
        stockfishEvaluator,
        habitMove.nextFen,
        habitMove.uci,
        fen,
      );
      habitEvalDropCp = deriveDropCp(sfHabit) ?? 0;
      const habitSharp = computeSharpnessAndCliff(
        sfHabit.multiPvEvalsCp,
        personalDrawRate,
        habitMove.nextFen,
      );
      habitIsDry = habitSharp.isDry || personalDrawRate > 0.45;
    }

    const bestUpgrade =
      soundCandidates.find(
        (c) => !habitMove || (c.uci !== habitMove.uci && c.san !== habitMove.san),
      ) ?? soundCandidates[0]!;

    // 1. Check for Unpunished Opponent Mistake (`>= 80cp` refutation missed by user)
    const nodeSf = await evaluateWithStockfish(stockfishEvaluator, fen);
    const nodeMultiPv = nodeSf.multiPvEvalsCp;
    const nodeRootCliff =
      nodeMultiPv.length >= 2 ? Math.abs(nodeMultiPv[0]! - nodeMultiPv[1]!) : 0;
    const opponentMistakeLossCp = Math.max(
      habitEvalDropCp,
      nodeSf.evalCp !== undefined && nodeSf.evalCp >= OPPONENT_MISTAKE_THRESHOLD_CP
        ? nodeSf.evalCp
        : 0,
      incomingOpponentMove && nodeRootCliff >= OPPONENT_MISTAKE_THRESHOLD_CP
        ? nodeRootCliff
        : 0,
    );

    if (
      opponentMistakeLossCp >= OPPONENT_MISTAKE_THRESHOLD_CP &&
      (!habitMove || habitMove.uci !== bestUpgrade.uci)
    ) {
      const key = `unpunished-opponent-mistake|${fen}`;
      if (!emittedTaskKeys.has(key)) {
        emittedTaskKeys.add(key);
        tasks.push({
          id: `task-mistake-${tasks.length + 1}`,
          type: 'unpunished-opponent-mistake',
          fen,
          moveHistorySan,
          gamesReached,
          userCurrentMoveSan: habitMove?.san,
          userWinRate: Number(userWinRate.toFixed(4)),
          recommendedMoveUci: bestUpgrade.uci,
          recommendedMoveSan: bestUpgrade.san,
          lichessWinRate: Number(bestUpgrade.lichessWinRate.toFixed(4)),
          venomScore: bestUpgrade.venomScore,
          sharpnessIndex: bestUpgrade.sharpnessIndex,
          opponentCliffCp: Math.max(bestUpgrade.opponentCliffCp, opponentMistakeLossCp),
          evalDropCp: bestUpgrade.evalDropCp,
        });
      }
      return;
    }

    // 2. Check for Win-Rate Leak (`userWinRate < 0.45`)
    if (
      userWinRate < 0.45 &&
      habitMove &&
      bestUpgrade.uci !== habitMove.uci &&
      bestUpgrade.effectiveWinRate > userWinRate
    ) {
      const key = `win-rate-leak|${fen}`;
      if (!emittedTaskKeys.has(key)) {
        emittedTaskKeys.add(key);
        tasks.push({
          id: `task-leak-${tasks.length + 1}`,
          type: 'win-rate-leak',
          fen,
          moveHistorySan,
          gamesReached,
          userCurrentMoveSan: habitMove.san,
          userWinRate: Number(userWinRate.toFixed(4)),
          recommendedMoveUci: bestUpgrade.uci,
          recommendedMoveSan: bestUpgrade.san,
          lichessWinRate: Number(bestUpgrade.lichessWinRate.toFixed(4)),
          venomScore: bestUpgrade.venomScore,
          sharpnessIndex: bestUpgrade.sharpnessIndex,
          opponentCliffCp: bestUpgrade.opponentCliffCp,
          evalDropCp: bestUpgrade.evalDropCp,
        });
      }
      return;
    }

    // 3. Check for Dry Habit Upgrade (`habitIsDry` when a non-dry high-Venom sideline exists)
    const sharpAlternative = soundCandidates.find(
      (c) =>
        (!habitMove || c.uci !== habitMove.uci) &&
        !c.isDry &&
        c.venomScore > (habitEvaluated?.venomScore ?? 0),
    );
    if (habitIsDry && habitMove && sharpAlternative) {
      const key = `dry-habit-upgrade|${fen}`;
      if (!emittedTaskKeys.has(key)) {
        emittedTaskKeys.add(key);
        tasks.push({
          id: `task-dry-${tasks.length + 1}`,
          type: 'dry-habit-upgrade',
          fen,
          moveHistorySan,
          gamesReached,
          userCurrentMoveSan: habitMove.san,
          userWinRate: Number(userWinRate.toFixed(4)),
          recommendedMoveUci: sharpAlternative.uci,
          recommendedMoveSan: sharpAlternative.san,
          lichessWinRate: Number(sharpAlternative.lichessWinRate.toFixed(4)),
          venomScore: sharpAlternative.venomScore,
          sharpnessIndex: sharpAlternative.sharpnessIndex,
          opponentCliffCp: sharpAlternative.opponentCliffCp,
          evalDropCp: sharpAlternative.evalDropCp,
        });
      }
    }
  }

  // Rank tasks by `gamesReached * venomScore` descending
  tasks.sort((a, b) => b.gamesReached * b.venomScore - a.gamesReached * a.venomScore);
  return tasks;
}
