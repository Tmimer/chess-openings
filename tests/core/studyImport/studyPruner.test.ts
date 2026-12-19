import { describe, expect, it } from 'vitest';
import type { LichessExplorerResponse } from '../../../src/core/lichessAutoBuilder';
import { createEmptyPersonalBook, indexGamesBatch } from '../../../src/core/personalBookEngine';
import {
  opponentChoicePositions,
  parseStudyPgn,
  pruneStudy,
  suggestImportOptions,
} from '../../../src/core/studyImport';
import type { PruneContext } from '../../../src/core/studyImport';
import { fixture, flatten, options, shape, study } from './helpers';

const prune = (s: ReturnType<typeof study>, o = options('white'), context?: PruneContext) => {
  const result = pruneStudy(s, o, context);
  return { ...result, lines: result.study.chapters.map((c) => shape(c.rootNodes)) };
};

describe('chapters', () => {
  const s = study(
    '1. e4 e5',
    { headers: '[FEN "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"]', moves: '1. e4 Kd7 (1... Ke7)' },
    { headers: '[White "A"]\n[Black "B"]', moves: '1. d4 d5 2. c4' },
    '{ text only }',
  );

  it('keeps selected chapters only, without counting the others as pruned', () => {
    const r = prune(s, options('white', { selectedChapterIndices: [0] }));
    expect(r.lines).toEqual(['e4 e5']);
    expect([r.prunedBranchesCount, r.prunedNodesCount, r.prunedChapters]).toEqual([0, 0, []]);
  });

  it('drops custom starts, model games and empty chapters, and says so', () => {
    const r = prune(s, options('white', { stripModelGames: true }));
    expect(r.lines).toEqual(['e4 e5']);
    expect(r.prunedChapters.map((c) => [c.chapterIndex, c.reason])).toEqual([
      [1, 'custom-start-fen'],
      [2, 'model-game'],
      [3, 'no-moves'],
    ]);
    expect([r.prunedBranchesCount, r.prunedNodesCount]).toEqual([2, 6]);
  });

  it('keeps them when asked to', () => {
    const r = prune(s, options('white', { includeCustomStartFens: true, stripModelGames: false }));
    expect(r.lines).toEqual(['e4 e5', 'e4 Kd7 (Ke7)', 'd4 d5 c4']);
  });
});

describe('depth', () => {
  const s = study('1. e4 e5 2. Nf3 (2. Bc4 Nc6 3. Qh5) Nc6 3. Bb5 a6');

  it('cuts every line after maxPlyDepth and counts exactly', () => {
    const r = prune(s, options('white', { maxPlyDepth: 4 }));
    expect(r.lines).toEqual(['e4 e5 Nf3 (Bc4 Nc6) Nc6']);
    expect([r.prunedBranchesCount, r.prunedNodesCount]).toEqual([2, 3]);
    expect(r.study.chapters[0]).toMatchObject({ totalPlies: 6, maxDepthPly: 4, branchCount: 1 });
  });

  it('0 means unlimited', () => {
    expect(prune(s).prunedNodesCount).toBe(0);
  });

  it('counts from the real move number of a custom start', () => {
    const custom = study({
      headers: '[FEN "r1bqkb1r/1p2pppp/p1np1n2/8/2B1P3/2N2N2/PP3PPP/R1BQ1RK1 w kq - 2 8"]',
      moves: '8. b4 Bg4 9. b5 axb5',
    });
    expect(prune(custom, options('white', { includeCustomStartFens: true, maxPlyDepth: 16 })).lines).toEqual(['b4 Bg4']);
  });
});

describe('own mistakes', () => {
  const s = study('1. e4 c5 2. Bc4? (2. Nf3 d6?! (2... Nc6??)) (2. c3?!) e6 3. Nf3');

  it('removes your bad moves with everything after them and keeps the correction', () => {
    const r = prune(s, options('white'));
    expect(r.lines).toEqual(['e4 c5 Nf3 d6 (Nc6)']);
    expect([r.prunedBranchesCount, r.prunedNodesCount]).toEqual([2, 4]);
  });

  it('keeps bad opponent moves: you want to know how to punish them', () => {
    expect(prune(s, options('black')).lines).toEqual(['e4 c5 Bc4 (Nf3 d6) (c3) e6 Nf3']);
  });

  it('keeps a dubious move that is the author\'s first choice (3. Bd3?! in the Schlechter study)', () => {
    const r = pruneStudy(parseStudyPgn(fixture('eiZ1Cmyl')), options('white'));
    expect(flatten(r.study.chapters[0]!.rootNodes).find((n) => n.san === 'Bd3')?.nags).toEqual([6]);
  });
});

describe('reach probability', () => {
  const s = study('1. e4 e5 (1... c5 2. Nf3 d6 (2... Nc6 3. Bb5)) (1... a6 2. d4) 2. Nf3 Nc6');
  const [afterE4] = s.chapters[0]!.rootNodes.map((n) => n.fen);
  const afterNf3 = flatten(s.chapters[0]!.rootNodes).find((n) => n.san === 'c5')!.children[0]!.fen;
  const reply = (uci: string, games: number) => ({ uci, san: '', white: games, draws: 0, black: 0 });
  const data: Record<string, LichessExplorerResponse> = {
    [afterE4!]: { white: 0, draws: 0, black: 0, moves: [reply('e7e5', 60), reply('c7c5', 39), reply('a7a6', 1)] },
    [afterNf3]: { white: 0, draws: 0, black: 0, moves: [reply('d7d6', 90), reply('b8c6', 10)] },
  };
  const explorer: PruneContext['explorer'] = (fen) => data[fen];

  it('multiplies opponent choices along the line and keeps your replies on kept branches', () => {
    const r = prune(s, options('white', { minReachProbability: 0.05 }), { explorer });
    // a6: 1 %. c5 Nf3 Nc6: 0.39 * 0.1 = 3.9 %.
    expect(r.lines).toEqual(['e4 e5 (c5 Nf3 d6) Nf3 Nc6']);
    expect([r.prunedBranchesCount, r.prunedNodesCount]).toEqual([2, 4]);
  });

  it('does nothing without data, below the sample minimum, or when switched off', () => {
    const on = options('white', { minReachProbability: 0.5 });
    expect(prune(s, on).prunedNodesCount).toBe(0);
    const thin: PruneContext['explorer'] = () => ({ white: 0, draws: 0, black: 0, moves: [reply('e7e5', 5)] });
    expect(prune(s, on, { explorer: thin }).prunedNodesCount).toBe(0);
    expect(prune(s, options('white'), { explorer }).prunedNodesCount).toBe(0);
  });

  it('prefers the player\'s own games over the explorer', () => {
    const book = createEmptyPersonalBook({ username: 'Me', platform: 'lichess', color: 'w' });
    indexGamesBatch(Array.from({ length: 40 }, () => '[White "Me"][Black "X"][Result "1-0"]\n1. e4 a6 2. d4 1-0'), book);
    const r = prune(s, options('white', { minReachProbability: 0.05 }), { explorer, personalBook: book });
    expect(r.lines).toEqual(['e4 a6 d4']);
  });

  it('lists the positions that need explorer data', () => {
    const fens = opponentChoicePositions(s, options('white'));
    expect(fens).toContain(afterE4);
    expect(fens).toContain(afterNf3);
    expect(fens.every((f) => f.split(' ')[1] === 'b')).toBe(true);
    expect(new Set(fens).size).toBe(fens.length);
  });
});

describe('purity and suggestions', () => {
  it('never changes the parsed study', () => {
    const s = study('1. e4 c5 2. Bc4? (2. Nf3) e6');
    const before = structuredClone(s);
    pruneStudy(s, options('white', { maxPlyDepth: 2 }));
    expect(s).toEqual(before);
  });

  it('suggests custom starts for the Smith-Morra study, whose chapters nearly all have one', () => {
    const s = parseStudyPgn(fixture('dfohWgXs'));
    const o = suggestImportOptions(s, { repertoireId: 'rep', side: 'white' });
    expect(o).toMatchObject({ includeCustomStartFens: true, maxPlyDepth: 22, conflictStrategy: 'ask', stripModelGames: true });
    // Without: 1, 2 (intro) and 3 (a quiz from Black's side).
    expect(o.selectedChapterIndices).toEqual(Array.from({ length: 35 }, (_, i) => i + 3));
    const strict = pruneStudy(s, { ...o, includeCustomStartFens: false });
    expect(strict.study.chapters).toHaveLength(2);
  });

  it('suggests the contract defaults for ordinary studies', () => {
    const s = parseStudyPgn(fixture('j43moXo6'));
    const o = suggestImportOptions(s, { repertoireId: 'rep', side: 'black' });
    expect(o.selectedChapterIndices).toEqual([1, 2, 3, 4]);
    expect(o.includeCustomStartFens).toBe(false);
  });

  it('does not empty the selection when the whole study is shown from the other side', () => {
    const o = suggestImportOptions(study('1. e4 c5 2. Nf3 d6', '1. d4 d5 2. c4 e6'), { repertoireId: 'rep', side: 'black' });
    expect(o.selectedChapterIndices).toEqual([0, 1]);
  });
});
