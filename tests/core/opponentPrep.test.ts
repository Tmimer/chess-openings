import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { createEmptyPersonalBook, indexGameIntoBook } from '../../src/workers/pgnIndexer.worker';
import { normalizeFen } from '../../src/core/pgnCompiler';
import type { PositionEvaluator } from '../../src/core/engineEvaluator';
import {
  addTargetsToRepertoire,
  bestCompatible,
  findCandidates,
  fitsWith,
  findOpponentTargets,
  formatLine,
  lockedMoves,
} from '../../src/core/opponentPrep';

/** The opponent plays Black. Against 1. e4 they play ...e5 and lose; against 1. d4 they play ...d5 and win. */
function opponentBook(lost = 12, won = 20) {
  const book = createEmptyPersonalBook({ username: 'rival', platform: 'lichess', color: 'b' });
  const add = (moves: string, result: string, n: number) => {
    for (let i = 0; i < n; i++) {
      indexGameIntoBook(`[White "someone"]\n[Black "rival"]\n[Result "${result}"]\n\n${moves} ${result}`, book);
    }
  };
  add('1. e4 e5 2. Nf3 f6', '1-0', lost);
  add('1. d4 d5 2. c4 e6', '0-1', won);
  return book;
}

/** Scores are from the side to move. After `badMove` the side to move stands `+cp`; all else is level. */
function fakeEngine(badFens: Record<string, number> = {}): PositionEvaluator {
  return async (fen) => {
    const key = normalizeFen(fen);
    const scoreCp = badFens[key] ?? 0;
    const bestMoveUci = new Chess(fen).moves({ verbose: true })[0]!.lan;
    return { scoreCp, bestMoveUci, lines: [{ multipv: 1, scoreCp }] } as never;
  };
}

const fenAfter = (...moves: string[]) => {
  const board = new Chess();
  for (const m of moves) board.move(m);
  return normalizeFen(board.fen());
};

describe('opponentPrep', () => {
  it('finds the positions where the opponent scores below their own average', () => {
    const weak = findCandidates(opponentBook()).filter((c) => c.weakness >= 0.05);
    expect(weak.some((c) => c.fen === fenAfter('e4'))).toBe(true);
    expect(weak.every((c) => c.path[0]!.san === 'e4')).toBe(true);
  });

  it('ignores positions with too few games', () => {
    expect(findCandidates(opponentBook(3, 20)).every((c) => c.path[0]!.san === 'd4')).toBe(true);
  });

  it('reports a habitual mistake with the move that punishes it', async () => {
    // After 2...f6 White (to move) is winning by 250.
    const engine = fakeEngine({ [fenAfter('e4', 'e5', 'Nf3', 'f6')]: 250 });
    const targets = await findOpponentTargets(opponentBook(), engine);
    const mistake = targets.find((t) => t.kind === 'habit-mistake')!;
    expect(mistake.mistake).toMatchObject({ san: 'f6', lossCp: 250, games: 12 });
    expect(formatLine(mistake.line)).toContain('1. e4 e5 2. Nf3 f6 3. ');
    expect(mistake.line.at(-1)!.mine).toBe(true);
  });

  it('drops lines that need a bad move of mine', async () => {
    // After 1. e4 Black (to move) is +300: e4 itself would be a blunder here.
    const engine = fakeEngine({ [fenAfter('e4')]: 300, [fenAfter('d4')]: 0 });
    const targets = await findOpponentTargets(opponentBook(), engine);
    expect(targets.every((t) => t.line[0]!.san !== 'e4')).toBe(true);
  });

  it('offers lines with different first moves, and ticks only ones that agree', async () => {
    const book = opponentBook(12, 20);
    for (let i = 0; i < 12; i++) {
      indexGameIntoBook('[White "x"]\n[Black "rival"]\n[Result "1-0"]\n\n1. c4 b6 1-0', book);
    }
    const targets = await findOpponentTargets(book, fakeEngine());
    const firsts = new Set(targets.map((t) => t.line[0]!.san));
    expect([...firsts].sort()).toEqual(['c4', 'e4']);
    const chosen = bestCompatible(targets);
    expect(new Set(chosen.map((t) => t.line[0]!.san)).size).toBe(1);
    expect(targets.some((t) => !fitsWith(t, chosen))).toBe(true);
  });

  it('puts the lines in a repertoire with cards, and keeps existing review schedules', async () => {
    const engine = fakeEngine({ [fenAfter('e4', 'e5', 'Nf3', 'f6')]: 250 });
    const targets = await findOpponentTargets(opponentBook(), engine);
    const params = { targets: bestCompatible(targets), id: 'prep-x', name: 'Prep vs rival', color: 'w' as const };
    const first = addTargetsToRepertoire({ ...params, now: new Date('2026-01-01') });
    expect(first.drillNodes.length).toBeGreaterThan(0);
    expect(first.drillNodes.every((n) => n.turn === 'w' && n.card)).toBe(true);

    const root = first.repertoire.nodes[first.repertoire.rootFen]!;
    root.card!.lapses = 3;
    const second = addTargetsToRepertoire({ ...params, existing: first.repertoire, now: new Date('2026-02-01') });
    expect(second.repertoire.nodes[second.repertoire.rootFen]!.card!.lapses).toBe(3);
    expect(second.repertoire.nodes[second.repertoire.rootFen]!.edges).toHaveLength(root.edges.length);
    expect(lockedMoves(second.repertoire).get(second.repertoire.rootFen)).toBe('e2e4');
  });
});
