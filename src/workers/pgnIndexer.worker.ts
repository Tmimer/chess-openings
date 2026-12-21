/**
 * Fast Ply-30 PGN & Game Stream Indexer Web Worker (`src/workers/pgnIndexer.worker.ts`).
 *
 * Parses game moves up to ply 30 (15 full moves), normalizes each position's FEN via
 * 4-field `normalizeFen` (invariant #1) so transpositions merge into a single `PersonalNode`,
 * and incrementally aggregates personal statistics (`games`, `wins`, `draws`, `losses`,
 * `lastPlayedMs`, `avgOpponentRating`) for both White and Black `PersonalBook` instances.
 */
import { Chess } from 'chess.js';
import type { Move, Square } from 'chess.js';
import { normalizeFen, STANDARD_START_FEN } from '../core/pgnCompiler';
import type {
  Color,
  GameFilters,
  MonthTally,
  NormalizedFen,
  PersonalBook,
  PersonalMoveStat,
  PersonalNode,
} from '../core/types';

export const MAX_OPENING_PLIES = 30;

export interface IndexingProgress {
  monthsCompleted: number;
  totalMonths: number;
  gamesIndexed: number;
}

/** Chess.com monthly archive game shape. */
export interface ChessComArchiveGame {
  url?: string;
  pgn?: string;
  end_time?: number;
  time_class?: string;
  rules?: string;
  white?: {
    username?: string;
    rating?: number;
    result?: string;
  };
  black?: {
    username?: string;
    rating?: number;
    result?: string;
  };
}

/** Lichess NDJSON game shape (`/api/games/user/{username}`). */
export interface LichessNdjsonGame {
  id?: string;
  variant?: string;
  speed?: string;
  createdAt?: number;
  lastMoveAt?: number;
  status?: string;
  winner?: 'white' | 'black';
  moves?: string;
  pgn?: string;
  initialFen?: string;
  players?: {
    white?: {
      user?: { name?: string; id?: string };
      rating?: number;
    };
    black?: {
      user?: { name?: string; id?: string };
      rating?: number;
    };
  };
}

export type IndexableGameInput = string | ChessComArchiveGame | LichessNdjsonGame;

export interface DualPersonalBooks {
  white?: PersonalBook;
  black?: PersonalBook;
}

/** Create an empty `PersonalBook` initialized with the root position node. */
export function createEmptyPersonalBook(params: {
  id?: string;
  username: string;
  platform: 'chesscom' | 'lichess';
  color: Color;
  lastSyncedTimestampMs?: number;
  sealedArchiveMonths?: string[];
}): PersonalBook {
  const rootFen = normalizeFen(STANDARD_START_FEN);
  const rootNode: PersonalNode = {
    fen: rootFen,
    turn: 'w',
    totalGames: 0,
    wins: 0,
    draws: 0,
    losses: 0,
    playerMoves: {},
    opponentMoves: {},
  };

  return {
    id: params.id ?? `${params.platform}-${params.username.toLowerCase()}-${params.color}`,
    username: params.username,
    platform: params.platform,
    color: params.color,
    totalGamesIndexed: 0,
    sealedArchiveMonths: params.sealedArchiveMonths ? [...params.sealedArchiveMonths] : [],
    lastSyncedTimestampMs: params.lastSyncedTimestampMs ?? 0,
    hasMonthlyCounts: true,
    nodes: {
      [rootFen]: rootNode,
    } as Record<NormalizedFen, PersonalNode>,
  };
}

interface ExtractedGameData {
  whiteUsername: string;
  blackUsername: string;
  whiteRating: number | undefined;
  blackRating: number | undefined;
  winner: 'w' | 'b' | 'd';
  playedAtMs: number;
  /** Time that orders games for incremental sync. Lichess's `since` compares the *start* of a game. */
  cursorMs: number;
  startFen: string;
  sanOrUciMoves: string[];
}

const CHESSCOM_LOSS_RESULTS = new Set([
  'checkmated',
  'timeout',
  'resigned',
  'lose',
  'abandoned',
  'kingofthehill',
  'threecheck',
  'bughousepartnerlose',
]);

const CHESSCOM_DRAW_RESULTS = new Set([
  'agreed',
  'repetition',
  'stalemate',
  'insufficient',
  '50move',
  'timevsinsufficient',
]);

export function parsePgnTagsAndMovetext(pgn: string): {
  tags: Record<string, string>;
  moves: string[];
} {
  const tags: Record<string, string> = {};
  const tagRegex = /\[\s*(\w+)\s+"((?:[^"\\]|\\.)*)"\s*\]/g;
  for (const match of pgn.matchAll(tagRegex)) {
    const key = match[1]?.toLowerCase();
    const val = (match[2] ?? '').replace(/\\(.)/g, '$1');
    if (key) tags[key] = val;
  }

  // Strip tag pairs, comments `{...}`, `;...`, variations `(...)` (keep only main game played),
  // NAGs `$1`, move numbers, and game termination markers.
  let body = pgn.replace(/\[\s*\w+\s+"(?:[^"\\]|\\.)*"\s*\]/g, ' ');
  body = body.replace(/\{[^}]*\}/g, ' ');
  body = body.replace(/;[^\n]*/g, ' ');

  // Remove parenthetical side variations (since personal games index the actual move played)
  let prev = '';
  while (prev !== body) {
    prev = body;
    body = body.replace(/\([^()]*\)/g, ' ');
  }

  body = body
    .replace(/\$\d+/g, ' ')
    .replace(/\b\d+\s*\.+/g, ' ')
    .replace(/(?:^|\s)(?:1-0|0-1|1\/2-1\/2|\*)(?=$|\s)/g, ' ');

  const rawTokens = body
    .split(/\s+/)
    .map((t) => t.replace(/[!?]+$/g, '').trim())
    .filter(Boolean);

  const moves: string[] = [];
  for (const tok of rawTokens) {
    if (moves.length >= MAX_OPENING_PLIES) break;
    const normalizedCastle = /^[O0](-[O0]){1,2}[+#]?$/.test(tok)
      ? tok.replace(/0/g, 'O')
      : tok;
    moves.push(normalizedCastle);
  }

  return { tags, moves };
}

function parseTimestampFromPgnTags(tags: Record<string, string>): number {
  const dateStr = tags['utcdate'] ?? tags['date'];
  const timeStr = tags['utctime'] ?? tags['endtime'] ?? '00:00:00';
  if (!dateStr || dateStr.includes('?')) return 0;
  const isoDate = dateStr.replace(/\./g, '-');
  const cleanTime = timeStr.split(' ')[0] ?? '00:00:00';
  const parsed = Date.parse(`${isoDate}T${cleanTime}Z`);
  return Number.isNaN(parsed) ? 0 : parsed;
}

const UNKNOWN_RATING = 1500;

function parseRating(tag: string | undefined): number | undefined {
  return Number(tag) || undefined;
}

/** Stable id of a Chess.com game. */
export function chessComGameId(game: ChessComArchiveGame): string {
  return game.url?.split('/').pop() || `${game.end_time}|${game.white?.username}|${game.black?.username}`;
}

function extractGameData(input: IndexableGameInput): ExtractedGameData | null {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    // Check if the string is an NDJSON line (starts with `{`)
    if (trimmed.startsWith('{')) {
      try {
        const parsedJson = JSON.parse(trimmed) as LichessNdjsonGame & ChessComArchiveGame;
        return extractGameData(parsedJson);
      } catch {
        return null;
      }
    }
    const { tags, moves } = parsePgnTagsAndMovetext(trimmed);
    if (moves.length === 0) return null;
    if (tags['variant'] && tags['variant'].toLowerCase() !== 'standard') {
      return null;
    }

    const res = tags['result'] ?? '*';
    const winner: 'w' | 'b' | 'd' =
      res === '1-0' ? 'w' : res === '0-1' ? 'b' : 'd';

    const playedAtMs = parseTimestampFromPgnTags(tags);
    return {
      whiteUsername: tags['white'] ?? '',
      blackUsername: tags['black'] ?? '',
      whiteRating: parseRating(tags['whiteelo']),
      blackRating: parseRating(tags['blackelo']),
      winner,
      playedAtMs,
      cursorMs: playedAtMs,
      startFen: tags['fen'] ?? STANDARD_START_FEN,
      sanOrUciMoves: moves,
    };
  }

  // Lichess NDJSON object check
  if ('players' in input || 'moves' in input || 'createdAt' in input || 'lastMoveAt' in input) {
    const lichess = input as LichessNdjsonGame;
    if (lichess.variant && lichess.variant !== 'standard') return null;

    let sanOrUciMoves: string[] = [];
    let tags: Record<string, string> = {};
    if (typeof lichess.moves === 'string' && lichess.moves.trim().length > 0) {
      sanOrUciMoves = lichess.moves
        .trim()
        .split(/\s+/)
        .slice(0, MAX_OPENING_PLIES);
    } else if (typeof lichess.pgn === 'string' && lichess.pgn.trim().length > 0) {
      const parsed = parsePgnTagsAndMovetext(lichess.pgn);
      sanOrUciMoves = parsed.moves;
      tags = parsed.tags;
    }
    if (sanOrUciMoves.length === 0) return null;

    const whiteUsername =
      lichess.players?.white?.user?.name ??
      lichess.players?.white?.user?.id ??
      tags['white'] ??
      '';
    const blackUsername =
      lichess.players?.black?.user?.name ??
      lichess.players?.black?.user?.id ??
      tags['black'] ??
      '';
    const whiteRating = lichess.players?.white?.rating ?? parseRating(tags['whiteelo']);
    const blackRating = lichess.players?.black?.rating ?? parseRating(tags['blackelo']);

    const winner: 'w' | 'b' | 'd' =
      lichess.winner === 'white'
        ? 'w'
        : lichess.winner === 'black'
          ? 'b'
          : tags['result'] === '1-0'
            ? 'w'
            : tags['result'] === '0-1'
              ? 'b'
              : 'd';

    const playedAtMs =
      lichess.lastMoveAt ?? lichess.createdAt ?? parseTimestampFromPgnTags(tags);
    const startFen =
      lichess.initialFen && lichess.initialFen !== 'startpos'
        ? lichess.initialFen
        : (tags['fen'] ?? STANDARD_START_FEN);

    return {
      whiteUsername,
      blackUsername,
      whiteRating,
      blackRating,
      winner,
      playedAtMs,
      cursorMs: lichess.createdAt ?? playedAtMs,
      startFen,
      sanOrUciMoves,
    };
  }

  // Chess.com archive game object
  const cc = input as ChessComArchiveGame;
  if (cc.rules && cc.rules !== 'chess') return null;

  let sanOrUciMoves: string[] = [];
  let tags: Record<string, string> = {};
  if (typeof cc.pgn === 'string' && cc.pgn.trim().length > 0) {
    const parsed = parsePgnTagsAndMovetext(cc.pgn);
    sanOrUciMoves = parsed.moves;
    tags = parsed.tags;
  }
  if (sanOrUciMoves.length === 0) return null;

  const whiteUsername = cc.white?.username ?? tags['white'] ?? '';
  const blackUsername = cc.black?.username ?? tags['black'] ?? '';
  const whiteRating = cc.white?.rating ?? parseRating(tags['whiteelo']);
  const blackRating = cc.black?.rating ?? parseRating(tags['blackelo']);

  let winner: 'w' | 'b' | 'd' = 'd';
  if (cc.white?.result === 'win' || CHESSCOM_LOSS_RESULTS.has(cc.black?.result ?? '')) {
    winner = 'w';
  } else if (cc.black?.result === 'win' || CHESSCOM_LOSS_RESULTS.has(cc.white?.result ?? '')) {
    winner = 'b';
  } else if (
    CHESSCOM_DRAW_RESULTS.has(cc.white?.result ?? '') ||
    CHESSCOM_DRAW_RESULTS.has(cc.black?.result ?? '')
  ) {
    winner = 'd';
  } else if (tags['result'] === '1-0') {
    winner = 'w';
  } else if (tags['result'] === '0-1') {
    winner = 'b';
  }

  const playedAtMs =
    typeof cc.end_time === 'number'
      ? cc.end_time * 1000
      : parseTimestampFromPgnTags(tags);

  return {
    whiteUsername,
    blackUsername,
    whiteRating,
    blackRating,
    winner,
    playedAtMs,
    cursorMs: playedAtMs,
    startFen: tags['fen'] ?? STANDARD_START_FEN,
    sanOrUciMoves,
  };
}

function ensurePersonalNode(book: PersonalBook, fen: NormalizedFen): PersonalNode {
  let node = book.nodes[fen];
  if (!node) {
    const turn: Color = fen.split(' ')[1] === 'b' ? 'b' : 'w';
    node = {
      fen,
      turn,
      totalGames: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      playerMoves: {},
      opponentMoves: {},
    };
    book.nodes[fen] = node;
  }
  return node;
}

/** Month (`YYYY/MM`, UTC) of a game. Games without a date get one that is before any date range. */
export function monthOf(playedAtMs: number): string {
  return playedAtMs > 0 ? new Date(playedAtMs).toISOString().slice(0, 7).replace('-', '/') : '0000/00';
}

function tallyMonth(
  months: Record<string, MonthTally>,
  playedAtMs: number,
  winInc: number,
  drawInc: number,
): Record<string, MonthTally> {
  const month = monthOf(playedAtMs);
  const [games, wins, draws] = months[month] ?? [0, 0, 0];
  months[month] = [games + 1, wins + winInc, draws + drawInc];
  return months;
}

function updateMoveStatMap(
  map: Record<string, PersonalMoveStat>,
  uci: string,
  san: string,
  nextFen: NormalizedFen,
  winInc: number,
  drawInc: number,
  lossInc: number,
  playedAtMs: number,
  opponentRating: number,
): void {
  const existing = map[uci];
  if (!existing) {
    map[uci] = {
      uci,
      san,
      nextFen,
      games: 1,
      wins: winInc,
      draws: drawInc,
      losses: lossInc,
      lastPlayedMs: playedAtMs,
      avgOpponentRating: opponentRating,
      months: tallyMonth({}, playedAtMs, winInc, drawInc),
    };
    return;
  }

  const totalRating = existing.avgOpponentRating * existing.games + opponentRating;
  existing.games += 1;
  existing.wins += winInc;
  existing.draws += drawInc;
  existing.losses += lossInc;
  if (existing.months) tallyMonth(existing.months, playedAtMs, winInc, drawInc);
  existing.lastPlayedMs = Math.max(existing.lastPlayedMs, playedAtMs);
  existing.avgOpponentRating = Number((totalRating / existing.games).toFixed(1));
}

function playFlexibleMove(chess: Chess, token: string): Move | null {
  try {
    return chess.move(token);
  } catch {
    if (/^[a-h][1-8][a-h][1-8][qrbn]?$/i.test(token)) {
      const from = token.slice(0, 2) as Square;
      const to = token.slice(2, 4) as Square;
      const promotion = token.slice(4, 5)?.toLowerCase() || undefined;
      try {
        return chess.move({ from, to, promotion });
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Index a single game up to `maxPlies` (default 30) into a target `PersonalBook`.
 * Returns `true` if the game matched `book.username` and `book.color` and was indexed.
 */
export function indexGameIntoBook(
  gameInput: IndexableGameInput,
  book: PersonalBook,
  maxPlies = MAX_OPENING_PLIES,
  /** Skip games up to and including this sync position (already in the book from an earlier sync). */
  minPlayedAtMs?: number,
  filters: GameFilters = {},
): boolean {
  const data = extractGameData(gameInput);
  if (!data) return false;
  if (minPlayedAtMs !== undefined && data.cursorMs <= minPlayedAtMs) return false;
  if (filters.minDateMs !== undefined && data.playedAtMs < filters.minDateMs) return false;

  const targetUser = book.username.trim().toLowerCase();
  const isWhite = data.whiteUsername.trim().toLowerCase() === targetUser;
  const isBlack = data.blackUsername.trim().toLowerCase() === targetUser;

  const playerColor: Color | null =
    book.color === 'w' && isWhite ? 'w' : book.color === 'b' && isBlack ? 'b' : null;
  if (!playerColor) return false;
  const knownOpponentRating = playerColor === 'w' ? data.blackRating : data.whiteRating;
  if (filters.minRating !== undefined && (knownOpponentRating ?? Infinity) < filters.minRating) return false;

  let chess: Chess;
  try {
    chess = new Chess(data.startFen);
  } catch {
    return false;
  }

  const winInc = data.winner === playerColor ? 1 : 0;
  const drawInc = data.winner === 'd' ? 1 : 0;
  const lossInc = data.winner !== 'd' && data.winner !== playerColor ? 1 : 0;
  const opponentRating = knownOpponentRating ?? UNKNOWN_RATING;
  const playedAtMs = data.playedAtMs;

  const visitedNodesInGame = new Set<NormalizedFen>();
  const recordNodeVisit = (fen: NormalizedFen): PersonalNode => {
    const node = ensurePersonalNode(book, fen);
    if (!visitedNodesInGame.has(fen)) {
      visitedNodesInGame.add(fen);
      node.totalGames += 1;
      node.wins += winInc;
      node.draws += drawInc;
      node.losses += lossInc;
    }
    return node;
  };

  let curFen = normalizeFen(chess.fen());
  let curNode: PersonalNode | null = null;

  const pliesLimit = Math.min(maxPlies, data.sanOrUciMoves.length);
  let playedAnyMove = false;

  for (let ply = 0; ply < pliesLimit; ply++) {
    const token = data.sanOrUciMoves[ply]!;
    const move = playFlexibleMove(chess, token);
    if (!move) break;

    if (!playedAnyMove) {
      playedAnyMove = true;
      curNode = recordNodeVisit(curFen);
    }
    const uci = `${move.from}${move.to}${move.promotion ?? ''}`;
    const san = move.san;
    const nextFen = normalizeFen(chess.fen());

    const targetMap =
      curNode!.turn === playerColor ? curNode!.playerMoves : curNode!.opponentMoves;
    updateMoveStatMap(
      targetMap,
      uci,
      san,
      nextFen,
      winInc,
      drawInc,
      lossInc,
      playedAtMs,
      opponentRating,
    );

    curFen = nextFen;
    curNode = recordNodeVisit(curFen);
  }

  if (!playedAnyMove) return false;

  book.totalGamesIndexed += 1;
  book.lastSyncedTimestampMs = Math.max(book.lastSyncedTimestampMs, data.cursorMs);
  return true;
}

/**
 * Index a single game into a `{ white, black }` pair of `PersonalBook`s.
 * Automatically routes the game to the White or Black book depending on which color `username` played.
 */
export function indexGameIntoPersonalBooks(
  gameInput: IndexableGameInput,
  books: DualPersonalBooks,
  maxPlies = MAX_OPENING_PLIES,
  options: GameRoutingOptions = {},
): boolean {
  const wants = (side: BookSide) => !options.sides || options.sides.includes(side);
  let indexed = false;
  if (
    books.white &&
    wants('white') &&
    indexGameIntoBook(gameInput, books.white, maxPlies, options.minPlayedAtMs?.white, options.filters)
  ) {
    indexed = true;
  }
  if (
    books.black &&
    wants('black') &&
    indexGameIntoBook(gameInput, books.black, maxPlies, options.minPlayedAtMs?.black, options.filters)
  ) {
    indexed = true;
  }
  return indexed;
}

export type BookSide = 'white' | 'black';

/** Per-batch routing for dual-book indexing. */
export interface GameRoutingOptions {
  /** Only index into these books (e.g. a Chess.com month sealed for one color only). */
  sides?: BookSide[];
  /** Per-book "already synced up to" time: older games are skipped for that book. */
  minPlayedAtMs?: Partial<Record<BookSide, number>>;
  filters?: GameFilters;
}

/**
 * Index a batch of games (or multi-game PGN text) into `PersonalBook`(s) and emit progress.
 */
export function indexGamesBatch(
  games: Iterable<IndexableGameInput>,
  books: PersonalBook | DualPersonalBooks,
  options: {
    maxPlies?: number;
    monthsCompleted?: number;
    totalMonths?: number;
    filters?: GameFilters;
    onProgress?: (progress: IndexingProgress) => void;
  } = {},
): number {
  const dualBooks: DualPersonalBooks =
    'color' in books
      ? books.color === 'w'
        ? { white: books }
        : { black: books }
      : books;

  const maxPlies = options.maxPlies ?? MAX_OPENING_PLIES;
  let newlyIndexed = 0;

  for (const item of games) {
    if (indexGameIntoPersonalBooks(item, dualBooks, maxPlies, { filters: options.filters })) {
      newlyIndexed += 1;
    }
  }

  const totalIndexed =
    (dualBooks.white?.totalGamesIndexed ?? 0) + (dualBooks.black?.totalGamesIndexed ?? 0);

  options.onProgress?.({
    monthsCompleted: options.monthsCompleted ?? 1,
    totalMonths: options.totalMonths ?? 1,
    gamesIndexed: totalIndexed,
  });

  return newlyIndexed;
}

/* -------------------------------------------------------------------------- */
/* Web Worker Message Bridge                                                  */
/* -------------------------------------------------------------------------- */

export interface PgnIndexerWorkerRequest {
  type: 'index-batch';
  games: IndexableGameInput[];
  whiteBook?: PersonalBook;
  blackBook?: PersonalBook;
  monthsCompleted?: number;
  totalMonths?: number;
  maxPlies?: number;
}

export interface PgnIndexerWorkerResponse {
  type: 'progress' | 'complete';
  progress: IndexingProgress;
  whiteBook?: PersonalBook;
  blackBook?: PersonalBook;
}

export function handlePgnIndexerWorkerMessage(
  request: PgnIndexerWorkerRequest,
  emit: (response: PgnIndexerWorkerResponse) => void,
): void {
  const books: DualPersonalBooks = {
    white: request.whiteBook,
    black: request.blackBook,
  };

  indexGamesBatch(request.games, books, {
    maxPlies: request.maxPlies ?? MAX_OPENING_PLIES,
    monthsCompleted: request.monthsCompleted ?? 1,
    totalMonths: request.totalMonths ?? 1,
    onProgress: (progress) => {
      emit({
        type: 'progress',
        progress,
        whiteBook: books.white,
        blackBook: books.black,
      });
    },
  });

  const gamesIndexed =
    (books.white?.totalGamesIndexed ?? 0) + (books.black?.totalGamesIndexed ?? 0);

  emit({
    type: 'complete',
    progress: {
      monthsCompleted: request.monthsCompleted ?? 1,
      totalMonths: request.totalMonths ?? 1,
      gamesIndexed,
    },
    whiteBook: books.white,
    blackBook: books.black,
  });
}

/* -------------------------------------------------------------------------- */
/* Resident-book session protocol (used by `createWorkerGameIndexer`)         */
/* -------------------------------------------------------------------------- */

/**
 * Books stay inside the worker for a whole stream: the main thread sends only game batches and
 * receives counts, then fetches one snapshot at the end. This avoids structured-cloning
 * multi-megabyte books on every batch.
 */
export type PgnIndexerSessionRequest =
  | { type: 'session-begin'; id: number; whiteBook?: PersonalBook; blackBook?: PersonalBook }
  | {
      type: 'session-index';
      id: number;
      games: IndexableGameInput[];
      maxPlies?: number;
      routing?: GameRoutingOptions;
    }
  | { type: 'session-snapshot'; id: number };

export type PgnIndexerSessionResponse =
  | { type: 'session-ack'; id: number }
  | { type: 'session-indexed'; id: number; newlyIndexed: number; gamesIndexed: number }
  | { type: 'session-snapshot'; id: number; whiteBook?: PersonalBook; blackBook?: PersonalBook }
  | { type: 'session-error'; id: number; message: string };

/** Create a stateful handler for the resident-book protocol (one per worker). */
export function createPgnIndexerSessionHandler(): (
  request: PgnIndexerSessionRequest,
  emit: (response: PgnIndexerSessionResponse) => void,
) => void {
  let books: DualPersonalBooks = {};
  return (request, emit) => {
    try {
      switch (request.type) {
        case 'session-begin':
          books = { white: request.whiteBook, black: request.blackBook };
          emit({ type: 'session-ack', id: request.id });
          return;
        case 'session-index': {
          let newlyIndexed = 0;
          for (const game of request.games) {
            if (indexGameIntoPersonalBooks(game, books, request.maxPlies ?? MAX_OPENING_PLIES, request.routing)) {
              newlyIndexed += 1;
            }
          }
          emit({
            type: 'session-indexed',
            id: request.id,
            newlyIndexed,
            gamesIndexed: (books.white?.totalGamesIndexed ?? 0) + (books.black?.totalGamesIndexed ?? 0),
          });
          return;
        }
        case 'session-snapshot':
          emit({ type: 'session-snapshot', id: request.id, whiteBook: books.white, blackBook: books.black });
          return;
      }
    } catch (err) {
      emit({
        type: 'session-error',
        id: request.id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

const isDedicatedWorkerScope =
  typeof globalThis !== 'undefined' &&
  typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== 'undefined';

if (isDedicatedWorkerScope) {
  const workerGlobal = globalThis as unknown as {
    postMessage: (data: PgnIndexerWorkerResponse | PgnIndexerSessionResponse) => void;
    addEventListener: (
      type: 'message',
      listener: (event: MessageEvent<PgnIndexerWorkerRequest | PgnIndexerSessionRequest>) => void,
    ) => void;
  };
  const handleSession = createPgnIndexerSessionHandler();
  workerGlobal.addEventListener('message', (event) => {
    const data = event.data;
    if (!data) return;
    if (data.type === 'index-batch') {
      handlePgnIndexerWorkerMessage(data, (res) => workerGlobal.postMessage(res));
    } else {
      handleSession(data, (res) => workerGlobal.postMessage(res));
    }
  });
}
