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
  MIN_FREQUENCY,
  MIN_GAMES,
  usualMoves,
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

/** A book from `[moves, result, games]`. */
function bookOf(color: 'w' | 'b', lines: Array<[string, string, number]>) {
  const book = createEmptyPersonalBook({ username: 'rival', platform: 'lichess', color });
  const names = color === 'w' ? '[White "rival"]\n[Black "x"]' : '[White "x"]\n[Black "rival"]';
  for (const [moves, result, n] of lines) {
    for (let i = 0; i < n; i++) indexGameIntoBook(`${names}\n[Result "${result}"]\n\n${moves} ${result}`, book);
  }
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

  it('says how often a line comes up: their moves on the way, times how often they play the mistake', async () => {
    // Against 1. e4: ...e5 in 30 of 40 games, and then 2...f6 in 24 of 30. 75% x 80% = 60%.
    const book = bookOf('b', [
      ['1. e4 e5 2. Nf3 f6', '1/2-1/2', 24],
      ['1. e4 e5 2. Nf3 Nc6', '1/2-1/2', 6],
      ['1. e4 c5 2. Nf3 d6', '1/2-1/2', 10],
    ]);
    const engine = fakeEngine({ [fenAfter('e4', 'e5', 'Nf3', 'f6')]: 250 });
    const targets = await findOpponentTargets(book, engine);
    expect(targets).toHaveLength(1);
    expect(targets[0]!.frequency).toBeCloseTo(0.6);
    expect(targets[0]!.mistake).toMatchObject({ san: 'f6', games: 24 });
    expect(targets[0]!.mistake!.share).toBeCloseTo(0.8);
  });

  it('drops lines that come up in less than 15% of games, however bad the mistake', async () => {
    // 1...b6 in `n` of 100 games, always followed by the same blunder.
    const mistakes = async (n: number) => {
      const book = bookOf('b', [
        ['1. e4 b6 2. d4 f6', '1/2-1/2', n],
        ['1. e4 e5 2. Nf3 Nc6', '1/2-1/2', 100 - n],
      ]);
      const engine = fakeEngine({ [fenAfter('e4', 'b6', 'd4', 'f6')]: 600 });
      return (await findOpponentTargets(book, engine)).map((t) => t.frequency);
    };
    expect(MIN_FREQUENCY).toBe(0.15);
    expect(await mistakes(14)).toEqual([]);
    expect(await mistakes(15)).toEqual([0.15]);
  });

  it('counts the mistake itself in the 15%', async () => {
    // 1...b6 passes alone (24%), but they go wrong in only 58% of those games: 14%.
    const book = bookOf('b', [
      ['1. e4 b6 2. d4 f6', '1/2-1/2', 14],
      ['1. e4 b6 2. d4 Bb7', '1/2-1/2', 10],
      ['1. e4 e5 2. Nf3 Nc6', '1/2-1/2', 76],
    ]);
    const engine = fakeEngine({ [fenAfter('e4', 'b6', 'd4', 'f6')]: 600 });
    expect(await findOpponentTargets(book, engine)).toEqual([]);
  });

  it('needs 10 games in a position', async () => {
    const mistakes = (n: number) =>
      findOpponentTargets(
        bookOf('b', [['1. e4 e5 2. Nf3 f6', '1/2-1/2', n]]),
        fakeEngine({ [fenAfter('e4', 'e5', 'Nf3', 'f6')]: 250 }),
      );
    expect(MIN_GAMES).toBe(10);
    expect(await mistakes(9)).toHaveLength(0);
    expect(await mistakes(10)).toHaveLength(1);
  });

  it('does not take a bad score that may be luck for a weak spot', () => {
    // They score 50% overall. 4 of 12 is well below that, but happens by chance all the time; 8 of 40 does not.
    const weak = (wins: number, losses: number) => {
      const book = bookOf('b', [
        ['1. e4 e5', '0-1', wins],
        ['1. e4 e5', '1-0', losses],
        ['1. d4 d5', '0-1', 100 + losses],
        ['1. d4 d5', '1-0', 100 + wins],
      ]);
      return findCandidates(book).filter((c) => c.weakness > 0).length > 0;
    };
    expect(weak(4, 8)).toBe(false);
    expect(weak(8, 32)).toBe(true);
  });

  it('puts the most common line first, before a rarer but worse mistake', async () => {
    const book = bookOf('b', [
      ['1. e4 e5 2. Nf3 f6', '1/2-1/2', 70],
      ['1. e4 b6 2. d4 f6', '1/2-1/2', 30],
    ]);
    const engine = fakeEngine({
      [fenAfter('e4', 'e5', 'Nf3', 'f6')]: 120,
      [fenAfter('e4', 'b6', 'd4', 'f6')]: 900,
    });
    const targets = await findOpponentTargets(book, engine);
    expect(targets.map((t) => t.frequency)).toEqual([0.7, 0.3]);
  });

  it('lists one weak position per line, not every step of it', async () => {
    const targets = await findOpponentTargets(opponentBook(20, 20), fakeEngine());
    expect(targets.map((t) => t.kind)).toEqual(['weak-position']);
  });

  it('finds nothing when nothing passes, and then lists their usual moves', async () => {
    const book = bookOf('b', [
      ['1. e4 e5 2. Nf3 Nc6', '1/2-1/2', 30],
      ['1. e4 c5 2. Nf3 d6', '1/2-1/2', 10],
      ['1. e4 a6', '1/2-1/2', 2],
      ['1. d4 d5', '1/2-1/2', 9],
    ]);
    expect(await findOpponentTargets(book, fakeEngine())).toEqual([]);

    const usual = usualMoves(book);
    // 1. d4 has only 9 games, and 1...a6 is a rare reply.
    expect(usual.map((p) => p.after)).toEqual(['1. e4', '1. e4 e5 2. Nf3', '1. e4 c5 2. Nf3']);
    expect(usual[0]).toMatchObject({ games: 42, moves: [{ san: 'e5', games: 30 }, { san: 'c5', games: 10 }] });
    expect(usual[0]!.moves[0]!.share).toBeCloseTo(30 / 42);
  });

  it('starts the usual moves with their first move when they are White', () => {
    const book = bookOf('w', [['1. e4 e5 2. Nf3', '1-0', 12], ['1. d4 d5', '1-0', 4]]);
    expect(usualMoves(book)[0]).toMatchObject({
      after: '',
      games: 16,
      moves: [{ uci: 'e2e4', san: 'e4', nextFen: fenAfter('e4'), games: 12, share: 0.75 }, { san: 'd4', games: 4, share: 0.25 }],
    });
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
