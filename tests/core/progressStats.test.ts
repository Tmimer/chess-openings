import { describe, expect, it } from 'vitest';
import { Rating, State, createEmptyCard, fsrs } from 'ts-fsrs';
import { compilePgnToRepertoire } from '../../src/core/pgnCompiler';
import { computeProgress } from '../../src/core/progressStats';
import { fromFsrsCard, toFsrsCard } from '../../src/core/types';
import type { FSRSCardState, NormalizedFen, Repertoire } from '../../src/core/types';

const T0 = new Date(2026, 2, 1, 9, 0, 0); // local time
const s = fsrs();

/** Review a card with the given ratings, one day apart starting at `start`. */
function reviewed(fen: NormalizedFen, repId: string, ratings: Array<1 | 3>, start: Date): FSRSCardState {
  let card = createEmptyCard(start);
  let at = start;
  for (const r of ratings) {
    card = s.next(card, at, r === 1 ? Rating.Again : Rating.Good).card;
    at = new Date(at.getTime() + 86_400_000);
  }
  return fromFsrsCard(card, { nodeFen: fen, repertoireId: repId });
}

function trainableFens(rep: Repertoire): NormalizedFen[] {
  return Object.values(rep.nodes)
    .filter((n) => n.turn === rep.color && n.edges.length > 0)
    .map((n) => n.fen);
}

function withCard(rep: Repertoire, fen: NormalizedFen, card: FSRSCardState): Repertoire {
  return { ...rep, nodes: { ...rep.nodes, [fen]: { ...rep.nodes[fen]!, card } } };
}

describe('computeProgress', () => {
  it('counts new positions as due today and has no recall estimate yet', () => {
    const rep = compilePgnToRepertoire('1. e4 e5 2. Nf3 Nc6 3. Bb5 *', 'Ruy', 'w', { id: 'r', now: T0 });
    const p = computeProgress([rep], T0);
    expect(p.trainable).toBe(3);
    expect(p.newCount).toBe(3);
    expect(p.dueNow).toBe(3);
    expect(p.recall).toBeNull();
    expect(p.forecast).toHaveLength(14);
    expect(p.forecast[0]!.count).toBe(3);
    expect(p.forecast.slice(1).every((d) => d.count === 0)).toBe(true);
    expect(p.weakest).toEqual([]);
  });

  it('forecasts reviewed cards on their due day and ranks lapsed positions as weakest', () => {
    let rep = compilePgnToRepertoire('1. e4 e5 2. Nf3 Nc6 3. Bb5 *', 'Ruy', 'w', { id: 'r', now: T0 });
    const [root, second, third] = trainableFens(rep);
    const start = new Date(T0.getTime() - 3 * 86_400_000);
    rep = withCard(rep, root!, reviewed(root!, 'r', [3, 3, 3], start));
    // A position forgotten twice after it graduated to Review.
    rep = withCard(rep, second!, { ...reviewed(second!, 'r', [3, 1, 1], start), lapses: 2 });
    const p = computeProgress([rep], T0);

    expect(p.newCount).toBe(1);
    expect(p.reviewCount + p.learningCount).toBe(2);
    expect(p.recall).toBeGreaterThan(0);
    expect(p.recall).toBeLessThanOrEqual(1);
    expect(p.totalLapses).toBeGreaterThan(0);
    expect(p.weakest[0]!.fen).toBe(second);
    expect(p.weakest[0]!.line).toEqual(['1.e4', '1...e5']);
    // Every trainable position is somewhere in the forecast unless it is due beyond the window.
    const inWindow = p.forecast.reduce((n, d) => n + d.count, 0);
    expect(inWindow).toBeLessThanOrEqual(3);
    expect(inWindow).toBeGreaterThanOrEqual(1); // at least the new one (third) today
    expect(trainableFens(rep)).toContain(third);
  });

  it('folds overdue cards into today and reports per-repertoire rows', () => {
    const w = compilePgnToRepertoire('1. d4 *', 'QP', 'w', { id: 'w', now: T0 });
    const fen = trainableFens(w)[0]!;
    const overdue = reviewed(fen, 'w', [3], new Date(T0.getTime() - 60 * 86_400_000));
    expect(new Date(overdue.due).getTime()).toBeLessThan(T0.getTime());
    const b = compilePgnToRepertoire('1. e4 c5 *', 'Sicilian', 'b', { id: 'b', now: T0 });
    const p = computeProgress([withCard(w, fen, overdue), b], T0);
    expect(p.forecast[0]!.count).toBe(2);
    expect(p.repertoires.map((r) => [r.id, r.trainable, r.dueNow])).toEqual([
      ['w', 1, 1],
      ['b', 1, 1],
    ]);
    expect(p.repertoires[0]!.recall).not.toBeNull();
    expect(p.repertoires[1]!.recall).toBeNull();
    // Long overdue → recall well below a fresh review's.
    expect(p.recall!).toBeLessThan(s.retrievability(toFsrsCard(overdue), new Date(overdue.last_review!)));
  });

  it('counts positions reviewed today', () => {
    const rep = compilePgnToRepertoire('1. e4 *', 'E4', 'w', { id: 'r', now: T0 });
    const fen = trainableFens(rep)[0]!;
    const card = reviewed(fen, 'r', [3], new Date(T0.getTime() - 60_000));
    const p = computeProgress([withCard(rep, fen, { ...card, lastReviewMs: T0.getTime() - 60_000 })], T0);
    expect(p.reviewedToday).toBe(1);
    expect(card.state).not.toBe(State.New);
  });
});
