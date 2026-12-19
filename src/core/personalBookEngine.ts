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
 *     - Streams `https://lichess.org/api/games/user/{username}?moves=true&opening=true&since=${lastSyncedTimestampMs}&sort=dateAsc`
 *       with `Accept: application/x-ndjson` using `ReadableStream` line-by-line parsing. Oldest first, so an
 *       interrupted download continues where it stopped.
 *  3. Anti-Dry Sharpness & Opponent Fragility Cliff (`computeSharpnessAndCliff`):
 *     - Uses Stockfish `MultiPV 3` evaluations (`|PV[1] - PV[2]|` and `|PV[1] - PV[3]|`),
 *       decisiveness (`1 - drawRate`), and board tension/pawn symmetry to compute
 *       `{ sharpnessIndex, opponentCliffCp, isDry }`.
 *  4. Personal Book Scanner (`scanPersonalBookForVenomTasks`):
 *     - Walks the most-reached positions (default: at least 5 games, up to 40 tasks) and detects
 *       `win-rate-leak`, `dry-habit-upgrade` and `unpunished-opponent-mistake`, ranked by
 *       `gamesReached * venomScore`.
 */
import { Chess, SQUARES } from 'chess.js';
import type { Square } from 'chess.js';
import {
  chessComGameId,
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
import { capEvalCp, evalLossBetween } from './evalMath';
import { applyIndexedBooks, inlineGameIndexer } from './gameIndexer';
import type { GameBatchIndexer, GameIndexSession } from './gameIndexer';
import {
  computeBayesianSmoothedWinRate,
  computeEffectiveMinGames,
  computeGatedWinRate,
  computeSurpriseBonus,
  FALLBACK_MIN_CANDIDATE_GAMES,
} from './lichessAutoBuilder';
import type { LichessExplorerMove, LichessExplorerResponse } from './lichessAutoBuilder';
import { abortableSleep, abortReason, sharedLichessGate } from './lichessGate';
import type { LichessRequestGate } from './lichessGate';
import { buildLichessAuthHeaders, isLichessAuthError } from './lichessToken';
import { synthesizeFallbackExplorerResponse } from './explorerFallback';
import { normalizeFen, STANDARD_START_FEN } from './pgnCompiler';
import type {
  GameFilters,
  NormalizedFen,
  PersonalBook,
  PersonalMoveStat,
  PersonalNode,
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
/** Waits after an HTTP 429 on the Lichess game export before giving up. */
export const LICHESS_EXPORT_MAX_RETRIES = 3;
export const MIN_GAMES_FOR_INSIGHT = 5;
export const DEFAULT_MAX_INSIGHT_TASKS = 40;
/** Positions a scan looks at. Each costs an explorer request and several engine searches. */
export const DEFAULT_MAX_SCANNED_POSITIONS = 60;
/** Candidate moves checked with the engine per position, most played first. */
export const MAX_SCANNED_CANDIDATES = 6;
/** A habit that scores at least this is never called "dry". */
export const HEALTHY_WIN_RATE = 0.55;
export const OPPONENT_MISTAKE_THRESHOLD_CP = 80;

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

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

function pickFilters(source: GameFilters): GameFilters {
  return {
    ...(source.minDateMs !== undefined ? { minDateMs: source.minDateMs } : {}),
    ...(source.minRating !== undefined ? { minRating: source.minRating } : {}),
    ...(source.speeds !== undefined ? { speeds: [...source.speeds].sort() } : {}),
  };
}

/**
 * Whether `book` was built with exactly these filters. If not, start from an empty book: games skipped back
 * then are in sealed months (or before the Lichess `since` time) and would never be fetched.
 */
export function sameIndexFilters(book: PersonalBook, filters: GameFilters): boolean {
  const built = book.indexFilters ?? {};
  return (
    built.minDateMs === filters.minDateMs &&
    built.minRating === filters.minRating &&
    (built.speeds ?? []).join() === [...(filters.speeds ?? [])].sort().join()
  );
}

/**
 * The book as if only games from `firstMonth` (`YYYY/MM`) on had been indexed. Counts and results are exact for
 * books with {@link PersonalBook.hasMonthlyCounts}; moves from older versions are kept whole if they were
 * played in that time at all. Ratings stay averages over all games.
 */
export function personalBookSince(book: PersonalBook, firstMonth: string): PersonalBook {
  const narrow = (moves: Record<string, PersonalMoveStat>, totals: PersonalNode) => {
    const kept: Record<string, PersonalMoveStat> = {};
    for (const [uci, stat] of Object.entries(moves)) {
      let { games, wins, draws } = stat;
      if (stat.months) {
        [games, wins, draws] = [0, 0, 0];
        for (const [month, tally] of Object.entries(stat.months)) {
          if (month < firstMonth) continue;
          games += tally[0];
          wins += tally[1];
          draws += tally[2];
        }
      } else if (formatYearMonthUtc(new Date(stat.lastPlayedMs)) < firstMonth) {
        games = 0;
      }
      if (games === 0) continue;
      const losses = games - wins - draws;
      kept[uci] = { ...stat, games, wins, draws, losses };
      totals.totalGames += games;
      totals.wins += wins;
      totals.draws += draws;
      totals.losses += losses;
    }
    return kept;
  };

  const rootFen = normalizeFen(STANDARD_START_FEN);
  const nodes = {} as PersonalBook['nodes'];
  for (const node of Object.values(book.nodes)) {
    const next: PersonalNode = { ...node, totalGames: 0, wins: 0, draws: 0, losses: 0, playerMoves: {}, opponentMoves: {} };
    next.playerMoves = narrow(node.playerMoves, next);
    next.opponentMoves = narrow(node.opponentMoves, next);
    if (next.totalGames > 0 || node.fen === rootFen) nodes[node.fen] = next;
  }
  return { ...book, nodes, totalGamesIndexed: nodes[rootFen]?.totalGames ?? 0 };
}

function recordFilters(books: PersonalBook[], filters: GameFilters): void {
  for (const book of books) {
    if (Object.keys(filters).length > 0) book.indexFilters = filters;
    else delete book.indexFilters;
  }
}

/* -------------------------------------------------------------------------- */
/* Step 2.1: Chess.com Sequential Archive Streamer                            */
/* -------------------------------------------------------------------------- */

export interface ChessComStreamerOptions extends GameFilters {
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
 * `onApplied` runs only once the indexed games are really in `dual`: record progress there.
 */
async function withIndexSession<T>(
  indexer: GameBatchIndexer,
  dual: DualPersonalBooks,
  body: (session: GameIndexSession) => Promise<T>,
  onApplied: () => void = () => {},
): Promise<T> {
  const session = indexer.begin(dual);
  let result: T;
  try {
    result = await body(session);
  } catch (err) {
    try {
      applyIndexedBooks(dual, await session.finish());
      onApplied();
    } catch {
      // Keep the original error.
    }
    throw err;
  }
  applyIndexedBooks(dual, await session.finish());
  onApplied();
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
 * - Counts each game once, however often its month is fetched (`archiveGameIds`).
 * - Months that end before `minDateMs` are not fetched (and not sealed).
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
  const sleepFn = options.sleepFn ?? abortableSleep;
  const politeDelayMs = options.politeDelayMs ?? CHESSCOM_POLITE_DELAY_MS;
  const baseBackoffMs = options.baseBackoffMs ?? CHESSCOM_BASE_BACKOFF_MS;
  const maxRetries = options.maxRetries ?? 4;
  const currentYearMonth = formatYearMonthUtc(options.now ?? new Date());
  const maxPlies = options.maxPlies ?? MAX_OPENING_PLIES;
  const filters = pickFilters(options);
  const firstMonth = filters.minDateMs === undefined ? '' : formatYearMonthUtc(new Date(filters.minDateMs));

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
    .filter((entry) => booksNeeding(entry.yearMonth).length > 0)
    .filter((entry) => !entry.yearMonth || entry.yearMonth >= firstMonth);

  // Ids of months that are still sealed from an earlier sync are no longer needed.
  for (const book of books) {
    for (const month of book.sealedArchiveMonths) delete book.archiveGameIds?.[month];
  }
  const alreadyCounted = new Map(books.map((b) => [b, countedGames(b)]));
  const progress: Array<{ book: PersonalBook; yearMonth: string; gameIds: string[] }> = [];
  const recordProgress = () => {
    for (const { book, yearMonth, gameIds } of progress) {
      const ids = (book.archiveGameIds ??= {});
      ids[yearMonth] = [...new Set([...(ids[yearMonth] ?? []), ...gameIds])];
      // Seal any month strictly before the current calendar month
      if (yearMonth < currentYearMonth) book.sealedArchiveMonths.push(yearMonth);
    }
    recordFilters(books, filters);
  };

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
      let gamesIndexed = 0;
      for (const { batch, batchBooks } of splitByMissingBooks(
        games,
        needing,
        (book, game) => alreadyCounted.get(book)!(entry.yearMonth, game),
      )) {
        gamesIndexed = await session.indexBatch(batch, maxPlies, { sides: batchBooks.map(bookSide), filters });
      }
      if (entry.yearMonth) {
        const gameIds = games.map(chessComGameId);
        for (const book of needing) progress.push({ book, yearMonth: entry.yearMonth, gameIds });
      }

      monthsCompleted += 1;
      options.onProgress?.({
        monthsCompleted,
        totalMonths,
        gamesIndexed,
      });
    }
  }, recordProgress);

  const nowMs = (options.now ?? new Date()).getTime();
  for (const b of books) {
    if (nowMs > b.lastSyncedTimestampMs) {
      b.lastSyncedTimestampMs = nowMs;
    }
  }

  return options.book;
}

/** Tells which games `book` contains already. Call before a sync starts: indexing moves the book's sync time. */
function countedGames(book: PersonalBook): (yearMonth: string, game: ChessComArchiveGame) => boolean {
  if (book.archiveGameIds) {
    const byMonth = new Map(Object.entries(book.archiveGameIds).map(([month, ids]) => [month, new Set(ids)]));
    return (yearMonth, game) => byMonth.get(yearMonth)?.has(chessComGameId(game)) ?? false;
  }
  // Book from an older version, which didn't keep ids: it has everything in the month of its last sync up to then.
  const syncedAt = book.totalGamesIndexed > 0 ? book.lastSyncedTimestampMs : 0;
  const syncedMonth = syncedAt > 0 ? formatYearMonthUtc(new Date(syncedAt)) : null;
  return (yearMonth, game) => yearMonth === syncedMonth && (game.end_time ?? 0) * 1000 <= syncedAt;
}

/**
 * Group a month's games by which of `books` haven't counted them yet. Usually one batch: all games, all books.
 * Never returns nothing, so the caller always gets a current game count.
 */
function splitByMissingBooks(
  games: ChessComArchiveGame[],
  books: PersonalBook[],
  isCounted: (book: PersonalBook, game: ChessComArchiveGame) => boolean,
): Array<{ batch: ChessComArchiveGame[]; batchBooks: PersonalBook[] }> {
  const batches = new Map<string, { batch: ChessComArchiveGame[]; batchBooks: PersonalBook[] }>();
  for (const game of games) {
    const missing = books.filter((book) => !isCounted(book, game));
    if (missing.length === 0) continue;
    const key = missing.map((b) => b.color).join();
    const group = batches.get(key) ?? { batch: [], batchBooks: missing };
    group.batch.push(game);
    batches.set(key, group);
  }
  return batches.size > 0 ? [...batches.values()] : [{ batch: [], batchBooks: books }];
}

/* -------------------------------------------------------------------------- */
/* Step 2.2: Lichess NDJSON Streamer                                          */
/* -------------------------------------------------------------------------- */

export interface LichessStreamerOptions extends GameFilters {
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
  /** Request gate shared with the explorer and study calls (default: the app-wide one). */
  gate?: LichessRequestGate;
}

/**
 * Stream a player's Lichess games incrementally from:
 * `https://lichess.org/api/games/user/{username}?moves=true&opening=true&since=${lastSyncedTimestampMs}&sort=dateAsc`
 * with `Accept: application/x-ndjson` using `ReadableStream` line-by-line parsing.
 *
 * Oldest games come first: if the stream breaks, everything up to `lastSyncedTimestampMs` is indexed and the
 * next call continues from there. (Newest-first would leave a gap that is never fetched.)
 *
 * The request waits its turn in the shared Lichess gate, including the 60 s cooldown after a 429. The gate is
 * released once the answer starts, so a long download doesn't block the explorer.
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
  const filters = pickFilters(options);
  const sinceMs = Math.max(
    options.sinceMs ?? Math.min(...books.map((b) => b.lastSyncedTimestampMs ?? 0)),
    filters.minDateMs ?? 0,
  );
  // `since` is inclusive: without this the newest known game would be counted again on every sync.
  const minPlayedAtMs: Partial<Record<BookSide, number>> = {};
  for (const b of books) {
    if (b.lastSyncedTimestampMs > 0 && b.lastSyncedTimestampMs >= sinceMs) {
      minPlayedAtMs[bookSide(b)] = b.lastSyncedTimestampMs;
    }
  }
  const routing: GameRoutingOptions = { minPlayedAtMs, filters };
  const fetchFn = options.fetchFn ?? ((...args) => globalThis.fetch(...args));
  const maxPlies = options.maxPlies ?? MAX_OPENING_PLIES;
  const batchSize = Math.max(1, options.batchSize ?? 200);

  const url = `https://lichess.org/api/games/user/${encodeURIComponent(username)}?moves=true&opening=true&since=${sinceMs}&sort=dateAsc`;
  const response = await (options.gate ?? sharedLichessGate).fetch(
    url,
    {
      method: 'GET',
      headers: buildLichessAuthHeaders(options.token, undefined, {
        Accept: 'application/x-ndjson',
      }),
    },
    { fetchFn, signal: options.signal, maxRetries: LICHESS_EXPORT_MAX_RETRIES },
  );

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

      try {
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
      } catch (err) {
        // Don't leave the rest of a long download running for nobody.
        void reader.cancel().catch(() => undefined);
        throw err;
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
  }, () => recordFilters(books, filters));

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
 * - Mate scores count as "decisive" (see `capEvalCp`): one safe move against two that get mated is a
 *   cliff of about 1000 cp, and three ways of getting mated are no cliff at all.
 */
export function computeSharpnessAndCliff(
  multiPvEvalsCp: number[],
  drawRate: number,
  fen: string,
): SharpnessAndCliffResult {
  const clampedDraw = clamp01(drawRate);
  const decisiveness = clamp01(1 - clampedDraw);

  const pv1 = capEvalCp(multiPvEvalsCp[0] ?? 0);
  const pv2 = capEvalCp(multiPvEvalsCp[1] ?? pv1);
  const pv3 = capEvalCp(multiPvEvalsCp[2] ?? pv2);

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
  | ((
      fen: NormalizedFen,
      context?: { signal?: AbortSignal },
    ) => Promise<LichessExplorerResponse> | LichessExplorerResponse)
  | { enqueue: (params: { fen: string; signal?: AbortSignal }) => Promise<LichessExplorerResponse> };

export type FlexibleStockfishEvaluator =
  | ((
      fenAfterOrBefore: NormalizedFen | string,
      moveUci?: string,
      /** For candidate moves: the position before `moveUci`, so `evalDropCp` can be computed. */
      context?: { fenBefore?: NormalizedFen; signal?: AbortSignal },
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
  signal: AbortSignal | undefined,
): Promise<LichessExplorerResponse> {
  const context = signal ? { signal } : {};
  if (typeof fetcher === 'function') {
    return await fetcher(fen, context);
  }
  return await fetcher.enqueue({ fen, ...context });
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
  signal?: AbortSignal,
): Promise<CandidateStockfishAnalysis> {
  if (signal?.aborted) throw abortReason(signal);
  if (typeof evaluator === 'function') {
    const context = { ...(fenBefore ? { fenBefore } : {}), ...(signal ? { signal } : {}) };
    const res = await evaluator(fenAfterMove, moveUci, context);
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
      0.22 * (config.sharpnessWeight ?? 1) * (0.5 * sharpNorm + 0.5 * cliffFactor) * winRate) *
    soundnessRatio;

  if (isDry && config.style !== 'solid') {
    score *= 0.55;
  }

  return Math.max(0.01, Number(score.toFixed(4)));
}

export interface ScanPersonalBookOptions {
  /** Stop once this many tasks were found (default 40). Positions are visited most-played first. */
  maxTasks?: number;
  /** Ignore positions (and opponent moves) with fewer personal games than this (default 5). */
  minGames?: number;
  /** Positions to look at, most played first (default 60). This bounds the scan, however few tasks turn up. */
  maxPositions?: number;
  /** Aborting stops the running engine search and rejects. */
  signal?: AbortSignal;
  /** Called after every position, with the tasks found so far (best first). */
  onProgress?: (progress: { scanned: number; total: number; tasks: RepertoireInsightTask[] }) => void;
  /** Fall back to Stockfish MultiPV 3 + PersonalBook when Explorer returns HTTP 401 (default true). */
  fallbackOnAuthError?: boolean;
  /** Invoked once when HTTP 401 triggers Stockfish + PersonalBook fallback. */
  onAuthFallback?: () => void;
}

/**
 * Scan a player's `PersonalBook` at their most-reached positions and generate ranked
 * `RepertoireInsightTask` recommendations, at most one per position:
 *  - `'unpunished-opponent-mistake'`: the user's usual answer to an opponent move loses `>= 80cp` against the
 *    best one. Recommends the engine's best move, not the highest Venom Score.
 *  - `'win-rate-leak'`: `userWinRate < 0.45` and a sound high-Venom move with a better win rate exists.
 *  - `'dry-habit-upgrade'`: the user plays a high-draw / flat-MultiPV (`isDry`) move that scores below 55 %,
 *    and a sound, sharper move exists whose sample-gated win rate is at least as good as the user's.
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
  const maxTasks = options?.maxTasks ?? DEFAULT_MAX_INSIGHT_TASKS;
  const minGames = Math.max(1, options?.minGames ?? MIN_GAMES_FOR_INSIGHT);
  const maxPositions = Math.max(1, options?.maxPositions ?? DEFAULT_MAX_SCANNED_POSITIONS);
  const signal = options?.signal;
  let scanned = 0;
  let authFallbackActive = false;
  const isDone = () => tasks.length >= maxTasks || scanned >= maxPositions;
  const ranked = () =>
    [...tasks].sort((a, b) => b.gamesReached * b.venomScore - a.gamesReached * a.venomScore);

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
    .filter((node) => node.totalGames >= minGames)
    .sort((a, b) => b.totalGames - a.totalGames);
  const total = Math.min(maxPositions, candidateNodes.filter((n) => n.turn === userColor).length);

  for (const node of candidateNodes) {
    if (isDone()) break;
    if (signal?.aborted) throw abortReason(signal);
    if (node.turn !== userColor) {
      // Check opponent node's frequent opponent replies that might not have a separate node entry
      for (const oppMove of Object.values(node.opponentMoves)) {
        if (isDone()) break;
        if (oppMove.games < minGames) continue;
        const childNode = personalBook.nodes[oppMove.nextFen];
        if (childNode && childNode.totalGames >= minGames) {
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

  async function inspectUserNode(...args: Parameters<typeof findTask>): Promise<void> {
    await findTask(...args);
    scanned += 1;
    options?.onProgress?.({ scanned, total: Math.max(total, scanned), tasks: ranked() });
  }

  async function findTask(
    fen: NormalizedFen,
    gamesReached: number,
    userWinRate: number,
    habitMove: PersonalMoveStat | undefined,
    moveHistorySan: string[],
    incomingOpponentMove: PersonalMoveStat | undefined,
  ): Promise<void> {
    let explorerRes: LichessExplorerResponse;
    if (authFallbackActive) {
      explorerRes = await synthesizeFallbackExplorerResponse({ fen, personalBook, signal });
    } else {
      try {
        explorerRes = await queryLichessExplorer(lichessFetcher, fen, signal);
      } catch (err) {
        if (isLichessAuthError(err) && options?.fallbackOnAuthError !== false) {
          authFallbackActive = true;
          options?.onAuthFallback?.();
          explorerRes = await synthesizeFallbackExplorerResponse({ fen, personalBook, signal });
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

    // Same sample-size gate as the Auto-Builder.
    const minReqGames = computeEffectiveMinGames(config.minCandidateGames ?? FALLBACK_MIN_CANDIDATE_GAMES);

    // Pass 1: gather explorer stats + Stockfish data for every sample-qualified candidate.
    const gathered: Array<{
      raw: LichessExplorerMove;
      resolved: { uci: string; san: string; nextFen: NormalizedFen };
      gameCount: number;
      wins: number;
      sf: CandidateStockfishAnalysis;
    }> = [];
    const gamesOf = (m: LichessExplorerMove) => (m.white ?? 0) + (m.draws ?? 0) + (m.black ?? 0);
    for (const raw of [...explorerRes.moves].sort((a, b) => gamesOf(b) - gamesOf(a))) {
      const gameCount = gamesOf(raw);
      if (gameCount <= 0 || gameCount < minReqGames || gathered.length >= MAX_SCANNED_CANDIDATES) break;

      const resolved = resolveMoveOnBoard(fen, raw);
      if (!resolved) continue;

      const wins = userColor === 'w' ? raw.white : raw.black;
      const sf = await evaluateWithStockfish(stockfishEvaluator, resolved.nextFen, resolved.uci, fen, signal);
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
        ? evalLossBetween(bestMoverCp, -sf.evalCp)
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
        signal,
      );
      habitEvalDropCp = deriveDropCp(sfHabit) ?? 0;
      const habitSharp = computeSharpnessAndCliff(
        sfHabit.multiPvEvalsCp,
        personalDrawRate,
        habitMove.nextFen,
      );
      habitIsDry = habitSharp.isDry || personalDrawRate > 0.45;
    }

    // 1. Check for Unpunished Opponent Mistake (the user's own habit misses a `>= 80cp` refutation)
    const refutation =
      habitMove && incomingOpponentMove && habitEvalDropCp >= OPPONENT_MISTAKE_THRESHOLD_CP
        ? await findRefutation(fen, explorerRes, totalPosGames, evaluatedCandidates)
        : undefined;

    if (refutation && habitMove && refutation.uci !== habitMove.uci) {
      const key = `unpunished-opponent-mistake|${fen}`;
      if (!emittedTaskKeys.has(key)) {
        emittedTaskKeys.add(key);
        tasks.push({
          id: `task-mistake-${tasks.length + 1}`,
          type: 'unpunished-opponent-mistake',
          fen,
          moveHistorySan,
          gamesReached,
          userCurrentMoveSan: habitMove.san,
          userWinRate: Number(userWinRate.toFixed(4)),
          recommendedMoveUci: refutation.uci,
          recommendedMoveSan: refutation.san,
          lichessWinRate: Number(refutation.lichessWinRate.toFixed(4)),
          venomScore: refutation.venomScore,
          sharpnessIndex: refutation.sharpnessIndex,
          opponentCliffCp: Math.max(refutation.opponentCliffCp, habitEvalDropCp),
          evalDropCp: refutation.evalDropCp,
          ...(explorerRes.estimated ? { estimated: true } : {}),
        });
      }
      return;
    }

    // 2. Check for Win-Rate Leak (`userWinRate < 0.45`)
    const bestUpgrade = soundCandidates.find(
      (c) => c.uci !== habitMove?.uci && c.effectiveWinRate > userWinRate,
    );
    if (userWinRate < 0.45 && habitMove && bestUpgrade) {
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
          ...(explorerRes.estimated ? { estimated: true } : {}),
        });
      }
      return;
    }

    // 3. Check for Dry Habit Upgrade (`habitIsDry` when a non-dry high-Venom sideline exists)
    const sharpAlternative = soundCandidates.find(
      (c) =>
        c.uci !== habitMove?.uci &&
        !c.isDry &&
        c.effectiveWinRate >= userWinRate &&
        c.venomScore > (habitEvaluated?.venomScore ?? 0),
    );
    if (habitIsDry && habitMove && userWinRate < HEALTHY_WIN_RATE && sharpAlternative) {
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
          ...(explorerRes.estimated ? { estimated: true } : {}),
        });
      }
    }
  }

  /** The engine's best move in `fen`, with explorer statistics as far as there are any. */
  async function findRefutation(
    fen: NormalizedFen,
    explorerRes: LichessExplorerResponse,
    totalPosGames: number,
    evaluated: EvaluatedCandidate[],
  ): Promise<EvaluatedCandidate | undefined> {
    const position = await evaluateWithStockfish(stockfishEvaluator, fen, undefined, undefined, signal);
    const best =
      position.bestMoveUci || position.bestMoveSan
        ? resolveMoveOnBoard(fen, {
            uci: position.bestMoveUci ?? '',
            san: position.bestMoveSan ?? '',
            white: 0,
            draws: 0,
            black: 0,
          })
        : null;
    // Without a best move from the engine, the candidate that loses least is the closest thing to it.
    if (!best) return [...evaluated].sort((a, b) => a.evalDropCp - b.evalDropCp || b.venomScore - a.venomScore)[0];
    const known = evaluated.find((c) => c.uci === best.uci);
    if (known) return known;

    // Rarely played (that is why it goes unpunished): below the sample gate, so smooth what little data exists.
    const raw = explorerRes.moves.find((m) => m.uci === best.uci);
    const games = raw ? raw.white + raw.draws + raw.black : 0;
    const winRate = computeBayesianSmoothedWinRate(raw ? (userColor === 'w' ? raw.white : raw.black) : 0, games);
    const drawRate = games > 0 ? raw!.draws / games : 0;
    const sf = await evaluateWithStockfish(stockfishEvaluator, best.nextFen, best.uci, fen, signal);
    const sharpness = computeSharpnessAndCliff(sf.multiPvEvalsCp, drawRate, best.nextFen);
    const pickRate = games / totalPosGames;
    return {
      ...best,
      ...sharpness,
      lichessWinRate: winRate,
      effectiveWinRate: winRate,
      drawRate,
      pickRate,
      evalDropCp: 0,
      venomScore: computeAntiDryVenomScore({ winRate, drawRate, pickRate, evalDropCp: 0, ...sharpness, config }),
    };
  }

  return ranked();
}
