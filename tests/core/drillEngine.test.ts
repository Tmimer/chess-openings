import { fsrs, Rating, State } from 'ts-fsrs';
import { describe, expect, it } from 'vitest';
import {
  ASSISTED_REQUIRED_COLD_HITS,
  FULL_MISS_REQUIRED_COLD_HITS,
  dueNodes,
  findBookEdge,
  gradeAttempt,
  hintOriginSquare,
  isSessionComplete,
  nextWeakEntry,
  ratingForFirstTry,
} from '../../src/core/drillEngine';
import type { DrillOutcome, SessionWeakQueue } from '../../src/core/drillEngine';
import { compilePgnToRepertoire } from '../../src/core/pgnCompiler';
import { fromFsrsCard, toFsrsCard } from '../../src/core/types';
import type { FSRSCardState, RepertoireNode } from '../../src/core/types';

const NOW = new Date('2026-03-01T12:00:00.000Z');
const scheduler = fsrs();

const rep = compilePgnToRepertoire(
  '1. e4 e5 2. Nf3 {Develop with tempo [%cal Gg1f3]} Nc6 3. Bb5 (3. Bc4) a6 *',
  'Ruy',
  'w',
  { id: 'rep-1', now: NOW },
);

const trainable = Object.values(rep.nodes).filter((n) => n.card);
const nodeE4 = trainable.find((n) => n.edges[0]!.uci === 'e2e4')!; // 1.e4
const nodeNf3 = trainable.find((n) => n.edges[0]!.uci === 'g1f3')!; // 2.Nf3 (has comment)
const nodeBb5 = trainable.find((n) => n.edges[0]!.uci === 'f1b5')!; // 3.Bb5 / Bc4

type Overrides = Partial<{
  node: RepertoireNode;
  attemptNumber: 1 | 2;
  playedUci: string | null;
  elapsedMs: number;
  queue: SessionWeakQueue;
  now: Date;
}>;

const grade = (o: Overrides = {}): DrillOutcome =>
  gradeAttempt({
    node: o.node ?? nodeE4,
    attemptNumber: o.attemptNumber ?? 1,
    playedUci: o.playedUci === undefined ? 'e2e4' : o.playedUci,
    elapsedMs: o.elapsedMs ?? 6000,
    sessionWeakQueue: o.queue ?? [],
    now: o.now ?? NOW,
    scheduler,
  });

/** A node whose card is well-learned (stability well above 3 days). */
function withStability(node: RepertoireNode, stability: number): RepertoireNode {
  const lastReview = new Date(NOW.getTime() - 10 * 86400_000);
  const card: FSRSCardState = {
    ...node.card!,
    stability,
    difficulty: 5,
    state: State.Review,
    reps: 5,
    scheduled_days: 10,
    learning_steps: 0,
    last_review: lastReview.toISOString(),
    lastReviewMs: lastReview.getTime(),
    due: NOW.toISOString(),
  };
  return { ...node, card };
}

/** Feed an outcome's card back into the node, like the app would after persisting. */
function applied(node: RepertoireNode, out: DrillOutcome): RepertoireNode {
  return out.card ? { ...node, card: out.card } : node;
}

describe('fixtures', () => {
  it('has the expected trainable nodes', () => {
    expect(trainable).toHaveLength(3);
    expect(nodeNf3.edges[0]!.comment).toBe('Develop with tempo');
    expect(nodeBb5.edges.map((e) => e.uci)).toEqual(['f1b5', 'f1c4']);
  });
});

describe('Tier 1 — attempt 1 correct (cold-pass)', () => {
  it('returns cold-pass with Rating.Good for a slow solve', () => {
    const out = grade({ elapsedMs: 6000 });
    expect(out).toMatchObject({
      attemptNumber: 1,
      correct: true,
      status: 'cold-pass',
      fsrsRatingApplied: Rating.Good,
      sessionRemainingWeakCount: 0,
      advanceBoard: true,
      mustPlayBookMove: false,
      assistedRecall: false,
    });
    expect(out.hintOriginSquare).toBeUndefined();
    expect(out.reveal).toBeUndefined();
  });

  it('grades Good (not Easy) for a fast solve of a young card (stability <= 3 days)', () => {
    const out = grade({ elapsedMs: 1000 }); // new card: stability 0
    expect(out.fsrsRatingApplied).toBe(3);
    expect(grade({ node: withStability(nodeE4, 3), elapsedMs: 1000 }).fsrsRatingApplied).toBe(3);
  });

  it('grades Easy for a fast (< 2500 ms) solve with stability > 3 days', () => {
    const node = withStability(nodeE4, 10);
    expect(grade({ node, elapsedMs: 2499 }).fsrsRatingApplied).toBe(Rating.Easy);
    expect(grade({ node, elapsedMs: 2500 }).fsrsRatingApplied).toBe(Rating.Good); // boundary
    expect(grade({ node, elapsedMs: 9000 }).fsrsRatingApplied).toBe(Rating.Good);
  });

  it('updates the FSRS card: lastReviewMs, due in the future, reps, JSON-safe', () => {
    const out = grade();
    const card = out.card!;
    expect(card.lastReviewMs).toBe(NOW.getTime());
    expect(card.nodeFen).toBe(nodeE4.fen);
    expect(card.repertoireId).toBe('rep-1');
    expect(card.reps).toBe(1);
    expect(card.consecutiveColdHits).toBe(1);
    expect(new Date(card.due).getTime()).toBeGreaterThan(NOW.getTime());
    expect(typeof card.due).toBe('string');
    expect(JSON.parse(JSON.stringify(card))).toEqual(card);
    // the stored card is a valid ts-fsrs card again
    expect(toFsrsCard(card).due).toBeInstanceOf(Date);
  });

  it('does not mutate its inputs', () => {
    const before = JSON.stringify(nodeE4);
    const queue: SessionWeakQueue = Object.freeze([]);
    grade({ queue });
    grade({ attemptNumber: 2, playedUci: 'a2a3', queue });
    expect(JSON.stringify(nodeE4)).toBe(before);
    expect(queue).toHaveLength(0);
  });

  it('accepts any book edge as correct (alternative repertoire moves)', () => {
    expect(grade({ node: nodeBb5, playedUci: 'f1c4' }).status).toBe('cold-pass');
    expect(findBookEdge(nodeBb5, 'f1c4')?.san).toBe('Bc4');
    expect(findBookEdge(nodeBb5, 'a2a3')).toBeUndefined();
    expect(findBookEdge(nodeBb5, null)).toBeUndefined();
  });

  it('does not accept a side variation marked as a mistake, but does accept a dubious main move', () => {
    const marked = (nags: number[][]): RepertoireNode => ({
      ...nodeBb5,
      edges: nodeBb5.edges.map((e, i) => ({ ...e, nags: nags[i]! })),
    });
    for (const nag of [2, 4, 6]) {
      expect(grade({ node: marked([[], [nag]]), playedUci: 'f1c4' }).status).toBe('second-chance-hint');
      expect(grade({ node: marked([[nag], []]), playedUci: 'f1b5' }).status).toBe('cold-pass');
    }
    expect(grade({ node: marked([[], [5]]), playedUci: 'f1c4' }).status).toBe('cold-pass');
  });

  it('works for a node that has no card yet', () => {
    const bare: RepertoireNode = { ...nodeE4, card: undefined };
    const out = gradeAttempt({
      node: bare,
      repertoireId: 'rep-1',
      attemptNumber: 1,
      playedUci: 'e2e4',
      elapsedMs: 500,
      sessionWeakQueue: [],
      now: NOW,
      scheduler,
    });
    expect(out.card!.repertoireId).toBe('rep-1');
    expect(out.fsrsRatingApplied).toBe(Rating.Good);
  });
});

describe('Tier 2 — attempt 1 wrong (second-chance-hint)', () => {
  it('returns second-chance-hint with the origin square and does not advance', () => {
    const out = grade({ playedUci: 'd2d4' });
    expect(out).toMatchObject({
      attemptNumber: 1,
      correct: false,
      status: 'second-chance-hint',
      hintOriginSquare: 'e2',
      advanceBoard: false,
      mustPlayBookMove: false,
      sessionRemainingWeakCount: 0,
    });
  });

  it('applies NO FSRS grade yet and leaves the queue untouched', () => {
    const queue: SessionWeakQueue = [
      { nodeFen: nodeNf3.fen, repertoireId: 'rep-1', reason: 'full-miss', requiredColdHits: 2 },
    ];
    const out = grade({ playedUci: 'd2d4', queue });
    expect(out.fsrsRatingApplied).toBeUndefined();
    expect(out.card).toBeUndefined();
    expect(out.sessionWeakQueue).toEqual(queue);
    expect(out.sessionRemainingWeakCount).toBe(1);
  });

  it('hints the origin square of the PRIMARY book move', () => {
    expect(hintOriginSquare(nodeNf3)).toBe('g1');
    expect(hintOriginSquare(nodeBb5)).toBe('f1');
    expect(grade({ node: nodeNf3, playedUci: 'a2a3' }).hintOriginSquare).toBe('g1');
  });

  it('treats the Hint button (playedUci = null) as a forfeited cold attempt', () => {
    const out = grade({ playedUci: null });
    expect(out.status).toBe('second-chance-hint');
    expect(out.hintOriginSquare).toBe('e2');
    expect(out.correct).toBe(false);
  });
});

describe('Tier 2→3 — attempt 2 correct (assisted-pass)', () => {
  it('returns assisted-pass, grades Rating.Again and flags assisted recall', () => {
    const out = grade({ attemptNumber: 2, playedUci: 'e2e4' });
    expect(out).toMatchObject({
      attemptNumber: 2,
      correct: true,
      status: 'assisted-pass',
      fsrsRatingApplied: Rating.Again,
      assistedRecall: true,
      advanceBoard: true,
      mustPlayBookMove: false,
    });
    expect(out.reveal).toBeUndefined();
  });

  it('queues the node requiring 1 cold first-try pass', () => {
    const out = grade({ attemptNumber: 2 });
    expect(out.sessionWeakQueue).toEqual([
      { nodeFen: nodeE4.fen, repertoireId: 'rep-1', reason: 'assisted-recall', requiredColdHits: 1 },
    ]);
    expect(ASSISTED_REQUIRED_COLD_HITS).toBe(1);
    expect(out.sessionRemainingWeakCount).toBe(1);
    expect(out.card!.consecutiveColdHits).toBe(0);
    expect(isSessionComplete(out.sessionWeakQueue)).toBe(false);
  });

  it('does not inflate stability like a cold pass would', () => {
    const node = withStability(nodeE4, 8);
    const assisted = grade({ node, attemptNumber: 2 }).card!;
    const cold = grade({ node }).card!;
    expect(assisted.stability).toBeLessThan(node.card!.stability);
    expect(cold.stability).toBeGreaterThan(node.card!.stability);
    expect(assisted.lapses).toBe(node.card!.lapses + 1);
    expect(new Date(assisted.due).getTime()).toBeLessThan(new Date(cold.due).getTime());
  });
});

describe('Tier 3 — attempt 2 wrong (full-miss)', () => {
  it('returns full-miss, grades Again, reveals the green arrow + comment, forces the book move', () => {
    const out = grade({ node: nodeNf3, attemptNumber: 2, playedUci: 'b1c3' });
    expect(out).toMatchObject({
      attemptNumber: 2,
      correct: false,
      status: 'full-miss',
      fsrsRatingApplied: Rating.Again,
      advanceBoard: false,
      mustPlayBookMove: true,
      assistedRecall: false,
      bookMoveUci: 'g1f3',
    });
    expect(out.reveal).toEqual({
      bookMoveUci: 'g1f3',
      bookMoveSan: 'Nf3',
      comment: 'Develop with tempo',
      arrow: { orig: 'g1', dest: 'f3', brush: 'green' },
    });
  });

  it('queues the node requiring 2 consecutive cold first-try passes', () => {
    const out = grade({ attemptNumber: 2, playedUci: 'a2a3' });
    expect(out.sessionWeakQueue).toEqual([
      { nodeFen: nodeE4.fen, repertoireId: 'rep-1', reason: 'full-miss', requiredColdHits: 2 },
    ]);
    expect(FULL_MISS_REQUIRED_COLD_HITS).toBe(2);
    expect(out.card!.consecutiveColdHits).toBe(0);
    expect(out.card!.lastReviewMs).toBe(NOW.getTime());
  });

  it('a full-miss without a comment still reveals the arrow', () => {
    const out = grade({ node: nodeBb5, attemptNumber: 2, playedUci: 'a2a3' });
    expect(out.reveal!.comment).toBeUndefined();
    expect(out.reveal!.arrow).toEqual({ orig: 'f1', dest: 'b5', brush: 'green' });
  });
});

describe('sessionWeakQueue lock', () => {
  it('assisted-recall node leaves the queue after ONE cold first-try pass', () => {
    const miss = grade({ attemptNumber: 2 }); // assisted
    expect(isSessionComplete(miss.sessionWeakQueue)).toBe(false);
    expect(nextWeakEntry(miss.sessionWeakQueue)?.nodeFen).toBe(nodeE4.fen);

    const redrill = grade({ node: applied(nodeE4, miss), queue: miss.sessionWeakQueue, elapsedMs: 800 });
    expect(redrill.status).toBe('cold-pass');
    expect(redrill.card!.consecutiveColdHits).toBe(1);
    expect(redrill.sessionWeakQueue).toEqual([]);
    expect(redrill.sessionRemainingWeakCount).toBe(0);
    expect(isSessionComplete(redrill.sessionWeakQueue)).toBe(true);
  });

  it('full-miss node needs TWO consecutive cold passes before the session can complete', () => {
    const miss = grade({ attemptNumber: 2, playedUci: 'a2a3' });
    let node = applied(nodeE4, miss);

    const first = grade({ node, queue: miss.sessionWeakQueue });
    expect(first.card!.consecutiveColdHits).toBe(1);
    expect(first.sessionWeakQueue).toHaveLength(1); // still locked
    expect(isSessionComplete(first.sessionWeakQueue)).toBe(false);

    node = applied(node, first);
    const second = grade({ node, queue: first.sessionWeakQueue });
    expect(second.card!.consecutiveColdHits).toBe(2);
    expect(second.sessionWeakQueue).toEqual([]);
    expect(isSessionComplete(second.sessionWeakQueue)).toBe(true);
  });

  it('a wrong first try during re-drill resets the streak and keeps the lock', () => {
    const miss = grade({ attemptNumber: 2, playedUci: 'a2a3' });
    let node = applied(nodeE4, miss);
    const first = grade({ node, queue: miss.sessionWeakQueue });
    node = applied(node, first);
    expect(node.card!.consecutiveColdHits).toBe(1);

    // Wrong first try, then assisted second try: streak resets, requirement is NOT relaxed.
    const hint = grade({ node, queue: first.sessionWeakQueue, playedUci: 'a2a3' });
    expect(hint.status).toBe('second-chance-hint');
    const assisted = grade({ node, queue: first.sessionWeakQueue, attemptNumber: 2 });
    expect(assisted.card!.consecutiveColdHits).toBe(0);
    expect(assisted.sessionWeakQueue).toHaveLength(1); // upserted, not duplicated
    expect(assisted.sessionWeakQueue[0]).toMatchObject({ reason: 'full-miss', requiredColdHits: 2 });

    // Needs two fresh cold passes again.
    node = applied(node, assisted);
    const a = grade({ node, queue: assisted.sessionWeakQueue });
    expect(a.sessionWeakQueue).toHaveLength(1);
    const b = grade({ node: applied(node, a), queue: a.sessionWeakQueue });
    expect(b.sessionWeakQueue).toHaveLength(0);
  });

  it('a missed first try resets the streak even if the second try never happens', () => {
    const miss = grade({ attemptNumber: 2, playedUci: 'a2a3' });
    let node = applied(nodeE4, miss);
    const first = grade({ node, queue: miss.sessionWeakQueue });
    node = applied(node, first);

    const hint = grade({ node, queue: first.sessionWeakQueue, playedUci: null });
    expect(hint.card).toBeUndefined();
    const again = grade({ node, queue: hint.sessionWeakQueue });
    expect(again.card!.consecutiveColdHits).toBe(1);
    expect(isSessionComplete(again.sessionWeakQueue)).toBe(false);
    expect(again.sessionWeakQueue[0]).not.toHaveProperty('streakBroken');
    const last = grade({ node: applied(node, again), queue: again.sessionWeakQueue });
    expect(isSessionComplete(last.sessionWeakQueue)).toBe(true);
  });

  it('keeps the same position in two repertoires apart', () => {
    const other: RepertoireNode = { ...nodeE4, card: { ...nodeE4.card!, repertoireId: 'rep-2' } };
    const q1 = grade({ node: nodeE4, attemptNumber: 2 });
    const q2 = grade({ node: other, attemptNumber: 2, playedUci: 'a2a3', queue: q1.sessionWeakQueue });
    expect(q2.sessionWeakQueue.map((e) => [e.repertoireId, e.requiredColdHits])).toEqual([['rep-1', 1], ['rep-2', 2]]);
    const cleared = grade({ node: applied(nodeE4, q1), queue: q2.sessionWeakQueue });
    expect(cleared.sessionWeakQueue.map((e) => e.repertoireId)).toEqual(['rep-2']);
  });

  it('a re-drill only releases the lock: the schedule stays as graded at the miss', () => {
    const miss = grade({ attemptNumber: 2 });
    const out = grade({ node: applied(nodeE4, miss), queue: miss.sessionWeakQueue, elapsedMs: 100 });
    expect(out.fsrsRatingApplied).toBeUndefined();
    expect(out.card).toEqual({ ...miss.card!, consecutiveColdHits: 1 });
  });

  it('missing a move never leads to a longer interval than knowing it', () => {
    const known = grade({ node: nodeNf3, playedUci: 'g1f3' }).card!;
    // P1-3 of E2E_BUGS.md: missed twice, one cold pass, missed again, then two cold passes.
    let node = nodeBb5;
    let queue: SessionWeakQueue = [];
    let clock = NOW.getTime();
    const step = (attemptNumber: 1 | 2, playedUci: string) => {
      const out = grade({ node, attemptNumber, playedUci, queue, now: new Date((clock += 5_000)) });
      node = applied(node, out);
      queue = out.sessionWeakQueue;
    };
    for (const [attempt, uci] of [[1, 'a2a3'], [2, 'a2a3'], [1, 'f1b5'], [1, 'a2a3'], [2, 'a2a3'], [1, 'f1b5'], [1, 'f1b5']] as const) {
      step(attempt, uci);
    }
    expect(isSessionComplete(queue)).toBe(true);
    expect(node.card!.state).not.toBe(State.Review);
    expect(new Date(node.card!.due).getTime()).toBeLessThanOrEqual(new Date(known.due).getTime());
    expect(node.card!.stability).toBeLessThan(known.stability);
  });

  it('tracks several weak nodes independently and in order', () => {
    const q1 = grade({ node: nodeE4, attemptNumber: 2 }).sessionWeakQueue;
    const q2 = grade({ node: nodeNf3, attemptNumber: 2, playedUci: 'a2a3', queue: q1 }).sessionWeakQueue;
    expect(q2.map((e) => e.nodeFen)).toEqual([nodeE4.fen, nodeNf3.fen]);
    expect(q2.map((e) => e.requiredColdHits)).toEqual([1, 2]);
    expect(nextWeakEntry(q2)?.nodeFen).toBe(nodeE4.fen);

    // Clearing the first leaves the second locked.
    const cleared = grade({ node: nodeE4, queue: q2 });
    expect(cleared.sessionWeakQueue.map((e) => e.nodeFen)).toEqual([nodeNf3.fen]);
    expect(isSessionComplete(cleared.sessionWeakQueue)).toBe(false);
  });

  it('a cold pass on a node that is NOT weak never touches the queue', () => {
    const queue: SessionWeakQueue = [
      { nodeFen: nodeNf3.fen, repertoireId: 'rep-1', reason: 'assisted-recall', requiredColdHits: 1 },
    ];
    const out = grade({ node: nodeE4, queue });
    expect(out.sessionWeakQueue).toEqual(queue);
    expect(out.sessionRemainingWeakCount).toBe(1);
  });

  it('an empty queue is complete and has no next entry', () => {
    expect(isSessionComplete([])).toBe(true);
    expect(nextWeakEntry([])).toBeUndefined();
  });
});

describe('helpers & scheduling', () => {
  it('ratingForFirstTry', () => {
    expect(ratingForFirstTry(false, 100, 99)).toBe(1);
    expect(ratingForFirstTry(true, 5000, 99)).toBe(3);
    expect(ratingForFirstTry(true, 100, 3)).toBe(3);
    expect(ratingForFirstTry(true, 100, 3.01)).toBe(4);
  });

  it('dueNodes returns trainable due nodes, earliest first', () => {
    expect(dueNodes(rep, NOW)).toHaveLength(3);
    const later = new Date(NOW.getTime() + 3600_000);
    const out = grade();
    const updated = {
      ...rep,
      nodes: { ...rep.nodes, [nodeE4.fen]: { ...nodeE4, card: out.card } },
    };
    expect(dueNodes(updated, NOW).map((n) => n.fen)).not.toContain(nodeE4.fen);
    expect(dueNodes(updated, new Date(NOW.getTime() + 365 * 86400_000)).map((n) => n.fen)).toContain(nodeE4.fen);
    expect(dueNodes(updated, later).length).toBeGreaterThanOrEqual(2);
  });

  it('throws when a node has no book moves', () => {
    const leaf = Object.values(rep.nodes).find((n) => n.edges.length === 0)!;
    expect(() =>
      gradeAttempt({ node: leaf, attemptNumber: 1, playedUci: 'e2e4', elapsedMs: 0, sessionWeakQueue: [] }),
    ).toThrow(/no book moves/);
  });

  it('uses the default scheduler and clock when none are provided', () => {
    const out = gradeAttempt({ node: nodeE4, attemptNumber: 1, playedUci: 'e2e4', elapsedMs: 100, sessionWeakQueue: [] });
    expect(out.status).toBe('cold-pass');
    expect(Math.abs(out.card!.lastReviewMs - Date.now())).toBeLessThan(5000);
  });

  it('round-trips through fromFsrsCard/toFsrsCard with our extra fields intact', () => {
    const card = grade({ attemptNumber: 2 }).card!;
    const again = fromFsrsCard(toFsrsCard(card), {
      nodeFen: card.nodeFen,
      repertoireId: card.repertoireId,
      lastReviewMs: card.lastReviewMs,
      consecutiveColdHits: card.consecutiveColdHits,
    });
    expect(again).toEqual(card);
  });
});
