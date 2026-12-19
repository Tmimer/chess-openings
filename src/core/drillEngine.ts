/**
 * Drill engine — 3-tier FSRS second-chance protocol (GEMINI.md invariant #5).
 *
 *  Attempt 1 correct -> `cold-pass`:  Rating.Good, or Rating.Easy if solved in < 2500 ms AND the card's
 *                       stability is > 3 days.
 *                       If the node is in `sessionWeakQueue`, this is a re-drill of a move missed minutes ago:
 *                       it only releases the session lock (`consecutiveColdHits` is incremented, and the node
 *                       leaves the queue once its required cold hits are reached). It is not a review, so the
 *                       schedule set by Rating.Again stays; otherwise missing a move and repeating it would
 *                       end in a longer interval than knowing it right away.
 *  Attempt 1 wrong   -> `second-chance-hint`: origin square of the primary book move is hinted, board does NOT
 *                       advance, nothing is graded yet. (The Hint button counts as a wrong first attempt:
 *                       call with `playedUci: null`.)
 *  Attempt 2 correct -> `assisted-pass`: Rating.Again (cue-dependent recall must not inflate stability), flagged
 *                       `assistedRecall`, node enters `sessionWeakQueue` needing 1 cold first-try pass.
 *  Attempt 2 wrong   -> `full-miss`: Rating.Again, book move arrow + comment revealed, the user must physically
 *                       play the book move to advance, node enters `sessionWeakQueue` needing 2 consecutive
 *                       cold first-try passes.
 *
 * The session cannot complete while `sessionWeakQueue` is non-empty (`isSessionComplete`).
 *
 * Everything here is pure: inputs are never mutated; the updated card and queue are returned. Persisting
 * the card is the caller's job. Scheduling uses `ts-fsrs` through `toFsrsCard` / `fromFsrsCard`.
 */
import { Rating, createEmptyCard, fsrs } from 'ts-fsrs';
import type { FSRS } from 'ts-fsrs';
import { fromFsrsCard, toFsrsCard, toNormalizedFen } from './types';
import type {
  DrillAttemptResult,
  FSRSCardState,
  NormalizedFen,
  Repertoire,
  RepertoireEdge,
  RepertoireNode,
} from './types';

/* -------------------------------------------------------------------------- */
/* Move numbers for normalized positions                                      */
/* -------------------------------------------------------------------------- */

const pliesFromRootCache = new WeakMap<Repertoire, Map<NormalizedFen, number>>();

/** Shortest ply distance from `repertoire.rootFen` to every reachable node (BFS, cached per repertoire). */
function pliesFromRoot(repertoire: Repertoire): Map<NormalizedFen, number> {
  const cached = pliesFromRootCache.get(repertoire);
  if (cached) return cached;
  const dist = new Map<NormalizedFen, number>([[repertoire.rootFen, 0]]);
  const queue: NormalizedFen[] = [repertoire.rootFen];
  while (queue.length > 0) {
    const fen = queue.shift()!;
    const d = dist.get(fen)!;
    for (const edge of repertoire.nodes[fen]?.edges ?? []) {
      if (dist.has(edge.nextFen)) continue;
      dist.set(edge.nextFen, d + 1);
      queue.push(edge.nextFen);
    }
  }
  pliesFromRootCache.set(repertoire, dist);
  return dist;
}

/**
 * Full 6-field FEN for a repertoire node with a real fullmove number, so PVs and engine lines
 * are numbered from the actual move (e.g. `2...Nf6`) instead of restarting at `1.`.
 * Normalized FENs drop the move counters; the shortest path from the root restores them.
 * Unreachable positions fall back to fullmove `1`.
 */
export function drillBoardFen(repertoire: Repertoire, fen: NormalizedFen | string): string {
  const key = toNormalizedFen(fen);
  const plies = pliesFromRoot(repertoire).get(key);
  const rootBlackToMove = repertoire.rootFen.split(' ')[1] === 'b';
  const fullmove = plies === undefined ? 1 : 1 + Math.floor((plies + (rootBlackToMove ? 1 : 0)) / 2);
  return `${key} 0 ${fullmove}`;
}

/**
 * The opponent move that leads into `fen` along the shortest path from the root, so the drill can show it
 * animated before asking for the reply. `null` for the root, unreachable positions, or when the move into the
 * position was the repertoire owner's own move (e.g. two owner positions in a row cannot happen in a
 * well-formed tree, but imported DAGs may be odd).
 */
export function findLeadInMove(
  repertoire: Repertoire,
  fen: NormalizedFen,
): { fromFen: NormalizedFen; uci: string } | null {
  const dist = pliesFromRoot(repertoire);
  let best: { fromFen: NormalizedFen; uci: string; d: number } | null = null;
  for (const node of Object.values(repertoire.nodes)) {
    if (node.turn === repertoire.color) continue;
    const d = dist.get(node.fen);
    if (d === undefined || (best && d >= best.d)) continue;
    const edge = node.edges.find((e) => e.nextFen === fen);
    if (edge) best = { fromFen: node.fen, uci: edge.uci, d };
  }
  return best ? { fromFen: best.fromFen, uci: best.uci } : null;
}

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

/** A first-try solve faster than this may be graded Easy. */
export const EASY_MAX_MS = 2500;
/** ...but only for cards whose stability (days) exceeds this. */
export const EASY_MIN_STABILITY_DAYS = 3;
/** Cold first-try passes needed to clear an assisted-recall node. */
export const ASSISTED_REQUIRED_COLD_HITS = 1;
/** Consecutive cold first-try passes needed to clear a full-miss node. */
export const FULL_MISS_REQUIRED_COLD_HITS = 2;

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export type WeakReason = 'assisted-recall' | 'full-miss';

/** A node the user must re-drill cold before the session can complete. */
export interface WeakQueueEntry {
  nodeFen: NormalizedFen;
  repertoireId: string;
  reason: WeakReason;
  /** Consecutive cold first-try passes required (1 for assisted-recall, 2 for full-miss). */
  requiredColdHits: number;
  /** A first try was missed since the last cold pass: the next cold pass counts as the first again. */
  streakBroken?: boolean;
}

export type SessionWeakQueue = readonly WeakQueueEntry[];

export interface GradeAttemptInput {
  node: RepertoireNode;
  /** Defaults to `node.card.repertoireId`. */
  repertoireId?: string;
  attemptNumber: 1 | 2;
  /**
   * The move the user played, in UCI (`e2e4`, `e7e8q`). `null` = no move (the Hint button):
   * on attempt 1 this forfeits the cold attempt exactly like a wrong move.
   */
  playedUci: string | null;
  /** Time from position shown to move played, in ms. */
  elapsedMs: number;
  sessionWeakQueue: SessionWeakQueue;
  /** Review time. Defaults to `new Date()`. */
  now?: Date;
  /** ts-fsrs scheduler. Defaults to a shared `fsrs()` instance. */
  scheduler?: FSRS;
}

/** Everything the UI needs to render the outcome of one attempt. */
export interface DrillOutcome extends DrillAttemptResult {
  /** Updated card (every status except `second-chance-hint`); a re-drill only changes its `consecutiveColdHits`. */
  card?: FSRSCardState;
  /** The queue after this attempt (new array; the input is untouched). */
  sessionWeakQueue: WeakQueueEntry[];
  /** True when recall needed the hint (`assisted-pass`). */
  assistedRecall: boolean;
  /** True when the board should advance to the position after the played book move. */
  advanceBoard: boolean;
  /** True when the user must now physically play `bookMoveUci` before the board advances (`full-miss`). */
  mustPlayBookMove: boolean;
  /** Primary book move (first edge) of the node. */
  bookMoveUci: string;
  /** Set on `full-miss`: green arrow + comment to reveal. */
  reveal?: {
    bookMoveUci: string;
    bookMoveSan: string;
    comment?: string;
    arrow: { orig: string; dest: string; brush: 'green' };
  };
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

let sharedScheduler: FSRS | undefined;
function defaultScheduler(): FSRS {
  return (sharedScheduler ??= fsrs());
}

/** The primary book move: the first edge (main line) of a node. */
export function primaryEdge(node: RepertoireNode): RepertoireEdge {
  const edge = node.edges[0];
  if (!edge) throw new Error(`Node has no book moves: ${node.fen}`);
  return edge;
}

/** `?`, `??`, `?!` */
const MISTAKE_NAGS = [2, 4, 6];

/**
 * The edge matching `uci`, if it is a book move. Every edge of the node counts as correct, except side
 * variations marked as mistakes: repertoires keep those to show the refutation (`8. Qe2?! Ng4!`).
 */
export function findBookEdge(node: RepertoireNode, uci: string | null): RepertoireEdge | undefined {
  if (uci === null) return undefined;
  return node.edges.find((e, i) => e.uci === uci && (i === 0 || !e.nags.some((n) => MISTAKE_NAGS.includes(n))));
}

/** Starting square of the primary book move (the square to highlight as a hint). */
export function hintOriginSquare(node: RepertoireNode): string {
  return primaryEdge(node).uci.slice(0, 2);
}

/** `Easy` if fast AND well-learned (stability > 3 days); else `Good`; `Again` if wrong. */
export function ratingForFirstTry(
  correct: boolean,
  elapsedMs: number,
  stabilityDays: number,
): 1 | 3 | 4 {
  if (!correct) return Rating.Again;
  return elapsedMs < EASY_MAX_MS && stabilityDays > EASY_MIN_STABILITY_DAYS ? Rating.Easy : Rating.Good;
}

/** The session may only complete when no weak nodes remain. */
export function isSessionComplete(queue: SessionWeakQueue): boolean {
  return queue.length === 0;
}

/** Next weak node to re-drill (front of the queue), or `undefined` when the lock is released. */
export function nextWeakEntry(queue: SessionWeakQueue): WeakQueueEntry | undefined {
  return queue[0];
}

/** Trainable nodes (`turn === color && edges.length > 0`) whose card is due at `now`, earliest first. */
export function dueNodes(repertoire: Repertoire, now: Date = new Date()): RepertoireNode[] {
  return Object.values(repertoire.nodes)
    .filter((n) => n.turn === repertoire.color && n.edges.length > 0)
    .filter((n) => !n.card || new Date(n.card.due).getTime() <= now.getTime())
    .sort((a, b) => dueMs(a) - dueMs(b));
}

function dueMs(node: RepertoireNode): number {
  return node.card ? new Date(node.card.due).getTime() : 0;
}

function upsertWeak(
  queue: SessionWeakQueue,
  node: RepertoireNode,
  repertoireId: string,
  reason: WeakReason,
  required: number,
): WeakQueueEntry[] {
  const existing = queue.find((e) => isEntryFor(e, node, repertoireId));
  const entry: WeakQueueEntry = {
    nodeFen: node.fen,
    repertoireId,
    // never relax an existing requirement; a full-miss label sticks over assisted-recall
    reason: existing?.reason === 'full-miss' ? 'full-miss' : reason,
    requiredColdHits: Math.max(existing?.requiredColdHits ?? 0, required),
  };
  // Keep a re-queued node at its current position; new weak nodes go to the back.
  if (existing) {
    const idx = queue.indexOf(existing);
    const copy = [...queue];
    copy[idx] = entry;
    return copy;
  }
  return [...queue, entry];
}

/** The same position can be weak in two repertoires at once, each with its own card and requirement. */
function isEntryFor(entry: WeakQueueEntry, node: RepertoireNode, repertoireId: string): boolean {
  return entry.nodeFen === node.fen && entry.repertoireId === repertoireId;
}

/* -------------------------------------------------------------------------- */
/* Grading                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Grade one attempt at a trainable node under the 3-tier protocol. Pure.
 *
 * @throws Error if the node has no book moves.
 */
export function gradeAttempt(input: GradeAttemptInput): DrillOutcome {
  const { node, attemptNumber, playedUci, elapsedMs, sessionWeakQueue } = input;
  const now = input.now ?? new Date();
  const scheduler = input.scheduler ?? defaultScheduler();
  const primary = primaryEdge(node);
  const repertoireId = input.repertoireId ?? node.card?.repertoireId ?? '';
  const correct = findBookEdge(node, playedUci) !== undefined;
  const isOwnEntry = (e: WeakQueueEntry) => isEntryFor(e, node, repertoireId);
  const weakEntry = sessionWeakQueue.find(isOwnEntry);

  const base = {
    attemptNumber,
    correct,
    bookMoveUci: primary.uci,
    assistedRecall: false,
    advanceBoard: false,
    mustPlayBookMove: false,
  };

  /** Apply `grade` to the card, with the given cold-hit counter. */
  const review = (grade: 1 | 3 | 4, coldHits: number): FSRSCardState => {
    const current: FSRSCardState =
      node.card ?? fromFsrsCard(createEmptyCard(now), { nodeFen: node.fen, repertoireId });
    const next = scheduler.next(toFsrsCard(current), now, grade).card;
    return fromFsrsCard(next, {
      nodeFen: node.fen,
      repertoireId: current.repertoireId || repertoireId,
      lastReviewMs: now.getTime(),
      consecutiveColdHits: coldHits,
    });
  };

  // ---- Attempt 1 -----------------------------------------------------------
  if (attemptNumber === 1) {
    if (correct) {
      // Tier 1: cold pass.
      const hits = (weakEntry?.streakBroken ? 0 : (node.card?.consecutiveColdHits ?? 0)) + 1;
      const isRedrill = weakEntry !== undefined && node.card !== undefined;
      const grade = isRedrill ? undefined : ratingForFirstTry(true, elapsedMs, node.card?.stability ?? 0);
      const card: FSRSCardState =
        grade === undefined ? { ...node.card!, consecutiveColdHits: hits } : review(grade, hits);
      const queue = weakEntry && hits >= weakEntry.requiredColdHits
        ? sessionWeakQueue.filter((e) => !isOwnEntry(e))
        : sessionWeakQueue.map((e) => {
            if (!isOwnEntry(e) || !e.streakBroken) return e;
            const { streakBroken: _cleared, ...entry } = e;
            return entry;
          });
      return {
        ...base,
        status: 'cold-pass',
        ...(grade === undefined ? {} : { fsrsRatingApplied: grade }),
        card,
        sessionWeakQueue: queue,
        sessionRemainingWeakCount: queue.length,
        advanceBoard: true,
      };
    }
    // Tier 2: bounce back and hint; no grade yet, board does not advance. The streak is gone right away,
    // even if the second try never happens.
    return {
      ...base,
      correct: false,
      status: 'second-chance-hint',
      hintOriginSquare: hintOriginSquare(node),
      sessionWeakQueue: sessionWeakQueue.map((e) => (isOwnEntry(e) ? { ...e, streakBroken: true } : e)),
      sessionRemainingWeakCount: sessionWeakQueue.length,
    };
  }

  // ---- Attempt 2 -----------------------------------------------------------
  if (correct) {
    // Assisted recall: graded Again, queued for ONE cold first-try pass.
    const queue = upsertWeak(sessionWeakQueue, node, repertoireId, 'assisted-recall', ASSISTED_REQUIRED_COLD_HITS);
    return {
      ...base,
      status: 'assisted-pass',
      fsrsRatingApplied: Rating.Again,
      card: review(Rating.Again, 0),
      sessionWeakQueue: queue,
      sessionRemainingWeakCount: queue.length,
      assistedRecall: true,
      advanceBoard: true,
    };
  }

  // Full miss: graded Again, book move revealed and must be played; TWO consecutive cold passes required.
  const queue = upsertWeak(sessionWeakQueue, node, repertoireId, 'full-miss', FULL_MISS_REQUIRED_COLD_HITS);
  return {
    ...base,
    correct: false,
    status: 'full-miss',
    fsrsRatingApplied: Rating.Again,
    card: review(Rating.Again, 0),
    sessionWeakQueue: queue,
    sessionRemainingWeakCount: queue.length,
    mustPlayBookMove: true,
    reveal: {
      bookMoveUci: primary.uci,
      bookMoveSan: primary.san,
      comment: primary.comment,
      arrow: { orig: primary.uci.slice(0, 2), dest: primary.uci.slice(2, 4), brush: 'green' },
    },
  };
}
