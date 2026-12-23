/**
 * VenomRep — locked core contracts (Phase 0).
 *
 * Every module (pgnCompiler, lichessAutoBuilder, stockfishDiffEngine, drillEngine,
 * Dexie schema, sync client, UI) imports its shared shapes from THIS file only.
 * Do not change an existing field without coordinating across all agents.
 *
 * Everything here must survive `JSON.stringify` / `JSON.parse` unchanged, because
 * the same shapes are stored in IndexedDB and exchanged with the FastAPI sync
 * server (`backend/main.py`). The one exception is `ts-fsrs` `Date` fields, which
 * are stored as ISO strings and hydrated by `toFsrsCard` (see below).
 */

import { Chess } from 'chess.js';
import type { Square } from 'chess.js';
import type { Card } from 'ts-fsrs';

/* -------------------------------------------------------------------------- */
/* FEN normalization                                                          */
/* -------------------------------------------------------------------------- */

/**
 * A 4-field FEN: `<piece placement> <active color> <castling> <en-passant>`.
 * The halfmove clock and fullmove number are stripped so that transpositions
 * reached by different move orders collapse into ONE `RepertoireNode` (one DAG
 * node, one shared FSRS schedule). (GEMINI.md invariant #1)
 *
 * Branded so a raw 6-field FEN cannot be used as a key by accident; obtain one
 * only via {@link toNormalizedFen}.
 */
export type NormalizedFen = string & { readonly __brand: 'NormalizedFen' };

/**
 * The one place that turns a FEN into a node key: drops the move counters, and the en-passant square unless
 * the side to move can legally capture there. Many tools set that square after every double pawn push,
 * which would give one position two keys.
 *
 * Never throws; `normalizeFen` in `pgnCompiler.ts` is the same plus validation.
 */
export function toNormalizedFen(fen: string): NormalizedFen {
  const fields = fen.trim().split(/\s+/).slice(0, 4);
  const enPassant = fields[3];
  if (enPassant !== undefined && enPassant !== '-' && !hasLegalEnPassant(fields.join(' '), enPassant)) {
    fields[3] = '-';
  }
  return fields.join(' ') as NormalizedFen;
}

function hasLegalEnPassant(fourFieldFen: string, square: string): boolean {
  try {
    const board = new Chess(`${fourFieldFen} 0 1`);
    // chess.js takes the square at its word and would "capture" thin air if no pawn has just passed it.
    const victim = board.get(`${square[0]}${board.turn() === 'w' ? 5 : 4}` as Square);
    if (victim?.type !== 'p' || victim.color === board.turn()) return false;
    return board.moves({ verbose: true }).some((m) => m.isEnPassant() && m.to === square);
  } catch {
    return false; // impossible en-passant square (wrong rank or side, ...)
  }
}

/** Side to move / repertoire owner: white or black. */
export type Color = 'w' | 'b';

/* -------------------------------------------------------------------------- */
/* Board annotations                                                          */
/* -------------------------------------------------------------------------- */

/** Arrow brush colors understood by the chessground `autoShapes` layer. */
export type ArrowBrush = 'green' | 'red' | 'blue' | 'yellow';

/** Arrows and circles drawn on the board for a given edge. Squares are algebraic (`e4`). */
export interface BoardAnnotation {
  arrows: Array<{ orig: string; dest: string; brush: ArrowBrush }>;
  /** `brush` is a free-form chessground brush name. */
  circles: Array<{ square: string; brush: string }>;
}

/* -------------------------------------------------------------------------- */
/* Repertoire graph                                                           */
/* -------------------------------------------------------------------------- */

/** A move leading from one {@link RepertoireNode} to the next. Identified by `uci` within its node. */
export interface RepertoireEdge {
  /** Move in UCI notation, e.g. `e2e4`, `e7e8q`. Unique key within a node's `edges`. */
  uci: string;
  /** Move in SAN, e.g. `Nf3`. */
  san: string;
  /** Normalized FEN of the position after this move. */
  nextFen: NormalizedFen;
  /** Numeric Annotation Glyphs (`1` = `!`, `2` = `?`, `3` = `!!`, …). */
  nags: number[];
  /** Free-text coaching comment shown on reveal / in the PGN. */
  comment?: string;
  annotations: BoardAnnotation;
  /** Lichess games that reached this move in the sampled rating/speed bracket. */
  gameCount?: number;
  /** Win rate (0..1) for the side playing this move. */
  winRate?: number;
  /** Draw rate (0..1). */
  drawRate?: number;
  /** Venom Score (GEMINI.md invariant #3). */
  venomScore?: number;
  /** Stockfish evaluation in centipawns, White's perspective. */
  evalCp?: number;
  /**
   * Epoch ms when this move was (re-)added to an existing repertoire. Sync keeps a deleted move only if it
   * was added again after the deletion (see {@link Repertoire.deletedEdges}). Missing = added long ago.
   */
  addedAt?: number;
  /** Epoch ms of the last change to `comment` (also set when it was removed). Sync keeps the latest edit. */
  commentAt?: number;
}

/**
 * Serializable ts-fsrs card state. Equal to ts-fsrs's `Card`, except `due` and
 * `last_review` are `string | Date` so the record survives JSON round-trips
 * (IndexedDB / FastAPI). Convert with {@link toFsrsCard} / {@link fromFsrsCard}.
 *
 * Extra fields:
 *  - `nodeFen`: the node this card schedules.
 *  - `repertoireId`: owning repertoire.
 *  - `lastReviewMs`: epoch ms of the last review. THE sync merge key — the
 *    FastAPI server keeps whichever record has the larger value.
 *  - `lapses`: redeclared from `Card` for explicitness.
 *  - `consecutiveColdHits`: consecutive unassisted successes in the current
 *    session; the 3-tier protocol requires 2 to clear a weak node.
 */
export interface FSRSCardState extends Omit<Card, 'due' | 'last_review'> {
  /** ISO-8601 string (preferred when persisted) or `Date`. */
  due: string | Date;
  /** ISO-8601 string (preferred when persisted) or `Date`. */
  last_review?: string | Date;
  nodeFen: NormalizedFen;
  repertoireId: string;
  /** Epoch milliseconds; `0` if the card has never been reviewed. */
  lastReviewMs: number;
  lapses: number;
  consecutiveColdHits: number;
}

/** Metadata `fromFsrsCard` needs besides the ts-fsrs `Card`. */
export interface FSRSCardMeta {
  nodeFen: NormalizedFen;
  repertoireId: string;
  /** Defaults to `card.last_review` in ms, else `0`. */
  lastReviewMs?: number;
  /** Defaults to `0`. */
  consecutiveColdHits?: number;
}

function toDate(value: string | Date, field: string): Date {
  const d = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new RangeError(`FSRSCardState.${field} is not a valid date: ${String(value)}`);
  }
  return d;
}

/**
 * Hydrate a persisted {@link FSRSCardState} into a ts-fsrs `Card`
 * (`due` / `last_review` become `Date` instances). Pure; does not mutate the input.
 * Our extra fields (`nodeFen`, `lastReviewMs`, …) are NOT copied onto the card.
 */
export function toFsrsCard(state: FSRSCardState): Card {
  const { due, last_review, nodeFen: _nodeFen, repertoireId: _repertoireId, lastReviewMs: _lastReviewMs, consecutiveColdHits: _cold, ...rest } = state;
  const card: Card = { ...rest, due: toDate(due, 'due') };
  if (last_review !== undefined) card.last_review = toDate(last_review, 'last_review');
  return card;
}

/**
 * Wrap a ts-fsrs `Card` into a JSON-safe {@link FSRSCardState}
 * (`due` / `last_review` serialized as ISO strings). Pure.
 */
export function fromFsrsCard(card: Card, meta: FSRSCardMeta): FSRSCardState {
  const { due, last_review, ...rest } = card;
  const state: FSRSCardState = {
    ...rest,
    due: toDate(due, 'due').toISOString(),
    nodeFen: meta.nodeFen,
    repertoireId: meta.repertoireId,
    lastReviewMs: meta.lastReviewMs ?? (last_review ? toDate(last_review, 'last_review').getTime() : 0),
    lapses: card.lapses,
    consecutiveColdHits: meta.consecutiveColdHits ?? 0,
  };
  if (last_review !== undefined) state.last_review = toDate(last_review, 'last_review').toISOString();
  return state;
}

/** A position in the repertoire DAG, keyed by its {@link NormalizedFen}. */
export interface RepertoireNode {
  fen: NormalizedFen;
  /** Side to move in `fen`. */
  turn: Color;
  /** Outgoing moves; unique by `uci`. The first one is the main line. */
  edges: RepertoireEdge[];
  /** FSRS schedule for this node (present on nodes the user must play). */
  card?: FSRSCardState;
  /**
   * Epoch ms when the user last changed the order of `edges` (e.g. made a move the main line). Sync keeps the
   * order from the copy with the latest change. Missing = never reordered.
   */
  edgeOrderAt?: number;
}

/** A complete opening repertoire for one color. */
export interface Repertoire {
  /** Stable unique id (UUID). Sync union key. */
  id: string;
  name: string;
  /** The color the user plays. */
  color: Color;
  rootFen: NormalizedFen;
  /** DAG nodes keyed by normalized FEN, so transpositions merge. */
  nodes: Record<NormalizedFen, RepertoireNode>;
  /** Epoch ms of the last modification. Sync metadata tie-break. */
  updatedAt: number;
  /**
   * Deleted moves, so sync doesn't bring them back from another device: key {@link deletedEdgeKey}
   * (`parentFen|uci`) → epoch ms of the deletion.
   */
  deletedEdges?: Record<string, number>;
}

/** Key of a move in {@link Repertoire.deletedEdges}. */
export function deletedEdgeKey(parentFen: string, uci: string): string {
  return `${parentFen}|${uci}`;
}

/* -------------------------------------------------------------------------- */
/* Lichess auto-builder                                                       */
/* -------------------------------------------------------------------------- */

/** Parameters for the Lichess auto-builder and Venom Score (GEMINI.md invariant #3). */
export interface VenomConfig {
  /** Lichess explorer rating buckets, e.g. `[1600, 1800, 2000]`. */
  ratings: number[];
  speeds: Array<'bullet' | 'blitz' | 'rapid' | 'classical'>;
  style: 'solid' | 'sharp' | 'venomous';
  /** Minimum frequency (0..1) for an opponent reply to be covered in the tree. */
  minOpponentFreq: number;
  /** Lower bound (0..1) of the "surprise" pick-rate band. Default `0.015`. */
  minSurpriseFreq: number;
  /** Upper bound (0..1) of the "surprise" pick-rate band. Default `0.15`. */
  maxSurpriseFreq: number;
  /** Stockfish soundness gate: max centipawns a candidate may lose vs. the best move. */
  maxEvalDropCp: number;
  /** Maximum tree depth in plies. */
  maxDepthPlies: number;
  /** Hard minimum of Lichess Explorer games for a candidate user move, at every depth (default `500`). */
  minCandidateGames?: number;
  /** How much sharpness and the opponent's eval cliff count in the Venom Score. Default `1`, builder range 0.5-2. */
  sharpnessWeight?: number;
  /**
   * Which Lichess opening database to read: `lichess` (online games, filtered by `ratings`/`speeds`) or
   * `masters` (over-the-board master games; `ratings`/`speeds` are ignored). Default `lichess`.
   */
  explorerDb?: 'lichess' | 'masters';
}

/** Explicit search anchor mode for the Venom Auto-Builder. */
export type SearchAnchorMode = 'tabiya' | 'current-board' | 'fill-gaps';

/** One ply along a repertoire opening stem / path. */
export interface OpeningStemPly {
  ply: number;
  turn: Color;
  uci: string;
  san: string;
  label: string;
  fenBefore: NormalizedFen;
  fenAfter: NormalizedFen;
}

/** Auto-detected canonical tabiya or initial trunk for a repertoire. */
export interface DetectedOpeningStem {
  rootFen: NormalizedFen;
  fullTrail: OpeningStemPly[];
  defaultLockedPlyCount: number;
  tabiyaFen: NormalizedFen;
  formattedTabiyaLine: string;
}

/** An uncovered common opponent reply after the tabiya detected in Mode C gap scanning. */
export interface RepertoireGap {
  opponentNodeFen: NormalizedFen;
  depthFromAnchor: number;
  moveHistorySan: string[];
  opponentMoveUci: string;
  opponentMoveSan: string;
  userTargetFen: NormalizedFen;
  opponentMoveGames: number;
  opponentPickRate: number;
  recommendedReply?: RepertoireEdge;
  topCandidates: RepertoireEdge[];
  /** Found without Lichess data: `opponentMoveGames` and `opponentPickRate` are engine estimates. */
  estimated?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Visual position diffing (GEMINI.md invariant #4)                           */
/* -------------------------------------------------------------------------- */

/** Result of comparing the user's (mistaken) move with the book move over a 4-ply continuation. */
export interface MoveDiffResult {
  userMoveUci: string;
  bookMoveUci: string;
  /** Centipawns, from the user's perspective, after the user move. */
  userEvalCp: number;
  /** Centipawns, from the user's perspective, after the book move. */
  bookEvalCp: number;
  /** Mate in N moves from the user's perspective (+N = user mates, -N = opponent mates), when forced mate exists. */
  userMate?: number;
  /** Mate in N moves from the user's perspective after the book move, when forced mate exists. */
  bookMate?: number;
  /** `bookEvalCp - userEvalCp`; positive means the book move is better. */
  evalDeltaCp: number;
  /** Opponent's immediate `PV[0]` reply to the user's move (drawn as the red arrow). */
  refutationMoveUci: string;
  refutationSan: string;
  /** Principal variation (UCI) after the user's move. */
  userPv: string[];
  /** Principal variation (UCI) after the book move. */
  bookPv: string[];
  /**
   * Per-square overlay comparing both branches after 4 plies, seen from the user's move: `gained-control` is
   * control only the user's move gets, `lost-control` is control only the book move gets.
   */
  squareDiffs: Array<{
    square: string;
    status: 'gained-control' | 'lost-control' | 'opponent-outpost' | 'material-lost';
  }>;
  /** Human-readable bullets, e.g. "Loses castling rights". */
  summaryDiffs: string[];
}

/* -------------------------------------------------------------------------- */
/* Drill engine — 3-tier FSRS second-chance protocol (GEMINI.md invariant #5) */
/* -------------------------------------------------------------------------- */

/**
 * Outcome of one attempt at a drill node.
 *  - `cold-pass`:  1st try correct -> Good (Easy if < 2500 ms).
 *  - `second-chance-hint`: 1st try wrong; origin square hinted, one more try allowed (no rating yet).
 *  - `assisted-pass`: 2nd try correct; flagged `AssistedRecall`, graded Again, queued for cold re-drill.
 *  - `full-miss`: 2nd try wrong; arrow + comment revealed, user must play it, graded Again, needs 2 cold hits.
 */
export interface DrillAttemptResult {
  attemptNumber: 1 | 2;
  correct: boolean;
  status: 'cold-pass' | 'second-chance-hint' | 'assisted-pass' | 'full-miss';
  /** Origin square of the correct move; set when `status === 'second-chance-hint'`. */
  hintOriginSquare?: string;
  /** ts-fsrs `Rating` applied (1 Again, 2 Hard, 3 Good, 4 Easy); absent while a second chance is pending. */
  fsrsRatingApplied?: 1 | 2 | 3 | 4;
  /** Nodes still in the end-of-session cold re-drill queue. */
  sessionRemainingWeakCount: number;
}

/* -------------------------------------------------------------------------- */
/* Sync                                                                       */
/* -------------------------------------------------------------------------- */

/** Body of `GET`/`POST /api/sync`. `syncedAt` is epoch ms, assigned by the server on responses. */
export interface SyncPayload {
  repertoires: Repertoire[];
  personalBooks?: PersonalBook[];
  syncedAt: number;
  /** Optional Lichess personal API token synced across devices (`lip_...`). */
  lichessToken?: string;
  /**
   * Deleted repertoires: id → epoch ms of the deletion. A repertoire is dropped on sync unless it was
   * changed after it was deleted (`updatedAt > deletedAt`).
   */
  deletedRepertoires?: Record<string, number>;
}

/* -------------------------------------------------------------------------- */
/* Personal Book & Anti-Dry Venom Recommender                                 */
/* -------------------------------------------------------------------------- */

/** Aggregated personal game statistics for a single move at a position. */
export interface PersonalMoveStat {
  uci: string;
  san: string;
  nextFen: NormalizedFen;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  lastPlayedMs: number;
  avgOpponentRating: number;
  /** The same counts per month the games were played in (`YYYY/MM`, UTC). Missing in books from older versions. */
  months?: Record<string, MonthTally>;
}

/** `[games, wins, draws]` */
export type MonthTally = [number, number, number];

/** A position in the player's personal opening tree, keyed by its {@link NormalizedFen}. */
export interface PersonalNode {
  fen: NormalizedFen;
  turn: 'w' | 'b';
  totalGames: number;
  wins: number;
  draws: number;
  losses: number;
  playerMoves: Record<string, PersonalMoveStat>;
  opponentMoves: Record<string, PersonalMoveStat>;
}

/** Full-history personal opening book for one platform and one color. */
export interface PersonalBook {
  id: string;
  username: string;
  platform: 'chesscom' | 'lichess';
  color: 'w' | 'b';
  totalGamesIndexed: number;
  sealedArchiveMonths: string[];
  /** Lichess: start time of the newest indexed game (the next `since`). Chess.com: time of the last sync. */
  lastSyncedTimestampMs: number;
  nodes: Record<NormalizedFen, PersonalNode>;
  /**
   * Chess.com games already counted, per month (`YYYY/MM`), for months that may be fetched again (the current
   * month, or months un-sealed later). Missing for books from older versions.
   */
  archiveGameIds?: Record<string, string[]>;
  /**
   * Filters the book was built with. Sealed months are never fetched again, so loosening a filter needs a
   * fresh book: compare with `sameIndexFilters`.
   */
  indexFilters?: GameFilters;
  /**
   * Opponent books: the games really were limited to `indexFilters.speeds`. Missing on books saved before that
   * worked, which hold every time control and have to be downloaded again.
   */
  speedsApplied?: boolean;
  /** Every move has its counts per month, so the book can be narrowed to a date range exactly. */
  hasMonthlyCounts?: boolean;
}

/** Optional limits on which games are indexed. */
export interface GameFilters {
  /** Skip games played before this time (epoch ms). Games without a known date are skipped too. */
  minDateMs?: number;
  /** Skip games against opponents rated below this. Games without a known rating are kept. */
  minRating?: number;
  /** Only these time controls were downloaded (sorted). Missing = all of them. */
  speeds?: string[];
}

/** Actionable repertoire upgrade recommendation surfaced from scanning a {@link PersonalBook}. */
export interface RepertoireInsightTask {
  id: string;
  type: 'win-rate-leak' | 'dry-habit-upgrade' | 'unpunished-opponent-mistake';
  fen: NormalizedFen;
  moveHistorySan: string[];
  gamesReached: number;
  userCurrentMoveSan?: string;
  userWinRate: number;
  recommendedMoveUci: string;
  recommendedMoveSan: string;
  lichessWinRate: number;
  venomScore: number;
  sharpnessIndex: number;
  opponentCliffCp: number;
  evalDropCp: number;
  /** Lichess was not available: `lichessWinRate` is an engine estimate. */
  estimated?: boolean;
}

