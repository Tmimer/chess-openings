import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import { exportRepertoireToPgn, normalizeFen, STANDARD_START_FEN } from '../../../src/core/pgnCompiler';
import {
  commitStudyMerge,
  conflictKey,
  createEmptyRepertoire,
  parseStudyPgn,
  previewStudyMerge,
} from '../../../src/core/studyImport';
import type { NormalizedFen, Repertoire } from '../../../src/core/types';
import type { RepertoireConflict } from '../../../src/types/contracts';
import { fixture, NOW, options, repertoire, reviewed, sans, study } from './helpers';

const fenAfter = (...moves: string[]): NormalizedFen => {
  const board = new Chess();
  moves.forEach((m) => board.move(m));
  return normalizeFen(board.fen());
};
const START = normalizeFen(STANDARD_START_FEN);
const empty = (side: 'white' | 'black') => createEmptyRepertoire({ id: 'rep', name: 'New', side, now: NOW });
const context = { now: NOW };

/** Every edge leads to an existing node by a legal move; cards sit exactly on trainable nodes. */
function expectSound(rep: Repertoire) {
  for (const [key, node] of Object.entries(rep.nodes)) {
    expect(node.fen).toBe(key);
    expect(new Set(node.edges.map((e) => e.uci)).size).toBe(node.edges.length);
    if (node.turn === rep.color && node.edges.length > 0) expect(node.card?.nodeFen).toBe(key);
    if (!node.card) expect(node.turn !== rep.color || node.edges.length === 0).toBe(true);
    for (const e of node.edges) {
      expect(rep.nodes[e.nextFen]).toBeDefined();
      const board = new Chess(`${key} 0 1`);
      board.move({ from: e.uci.slice(0, 2), to: e.uci.slice(2, 4), promotion: e.uci[4] });
      expect(normalizeFen(board.fen())).toBe(e.nextFen);
    }
  }
}

describe('importing into an empty repertoire', () => {
  it('creates nodes, edges with comments and drawings, and cards for your moves only', () => {
    const s = study('1. e4 { Best [%cal Ge2e4][%csl Rd5] } e5 2. Nf3! (2. Bc4 Nf6) Nc6');
    const { repertoire: rep, summary } = commitStudyMerge(empty('white'), s, options('white'), [], context);
    expectSound(rep);
    expect(rep.nodes[START]!.edges[0]).toEqual({
      uci: 'e2e4',
      san: 'e4',
      nextFen: fenAfter('e4'),
      nags: [],
      comment: 'Best',
      annotations: {
        arrows: [{ orig: 'e2', dest: 'e4', brush: 'green' }],
        circles: [{ square: 'd5', brush: 'red' }],
      },
      addedAt: NOW.getTime(),
    });
    expect(sans(rep, fenAfter('e4', 'e5'))).toEqual(['Nf3', 'Bc4']);
    expect(summary).toEqual({
      studyId: 'abcd1234',
      newPositionsCount: 6,
      transpositionMergesCount: 0,
      prunedBranchesCount: 0,
      preservedFsrsCardsCount: 0,
      conflicts: [],
    });
    expect(Object.keys(rep.nodes)).toHaveLength(7);
  });

  it('puts a first choice before a side variation seen earlier', () => {
    const s = study('1. e4 c5 2. Nc3 (2. d4 cxd4)', '1. e4 c5 2. Nf3');
    const { repertoire: rep } = commitStudyMerge(empty('white'), s, options('white'), [], context);
    expect(sans(rep, fenAfter('e4', 'c5'))).toEqual(['Nc3', 'Nf3', 'd4']);
  });

  it('merges transpositions between and within chapters into one node with one card', () => {
    const s = study('1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5', '1. Nf3 Nc6 2. e4 e5 3. Bc4 Nf6');
    const { repertoire: rep, summary } = commitStudyMerge(empty('white'), s, options('white'), [], context);
    expectSound(rep);
    expect(summary.transpositionMergesCount).toBe(1);
    expect(sans(rep, fenAfter('e4', 'e5', 'Nf3', 'Nc6', 'Bc4'))).toEqual(['Bc5', 'Nf6']);
  });

  it('keeps positions apart when only one of them allows en passant', () => {
    // Same pieces on the same squares, but only in the first line did d7-d5 just happen.
    const s = study('1. e4 a6 2. e5 d5 3. Nf3', '1. e4 d5 2. e5 a6 3. d4');
    const { repertoire: rep, summary } = commitStudyMerge(empty('white'), s, options('white'), [], context);
    expect(sans(rep, fenAfter('e4', 'a6', 'e5', 'd5'))).toEqual(['Nf3']);
    expect(sans(rep, fenAfter('e4', 'd5', 'e5', 'a6'))).toEqual(['d4']);
    expect(summary.transpositionMergesCount).toBe(0);
  });

  it('imports duplicate chapters once', () => {
    const line = '1. e4 { x } e5 2. Nf3 Nc6';
    const once = commitStudyMerge(empty('white'), study(line), options('white'), [], context);
    const twice = commitStudyMerge(empty('white'), study(line, line), options('white'), [], context);
    expect(twice.repertoire).toEqual(once.repertoire);
    expect(twice.summary).toEqual(once.summary);
  });

  it('joins different comments on the same move once', () => {
    const s = study('1. e4 { A } e5', '1. e4 { A } c5', '1. e4 { B } e6');
    const { repertoire: rep } = commitStudyMerge(empty('white'), s, options('white'), [], context);
    expect(rep.nodes[START]!.edges[0]!.comment).toBe('A | B');
  });

  it('survives move repetitions (cycles)', () => {
    const s = study('1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. e4');
    const { repertoire: rep } = commitStudyMerge(empty('white'), s, options('white'), [], context);
    expectSound(rep);
  });
});

describe('existing progress', () => {
  const mine = () => reviewed(repertoire('1. e4 e5 2. Nf3 { mine } (2. Nc3) Nc6 3. Bb5! a6 4. Ba4 *', 'white'));

  it('keeps every FSRS card exactly as it was, under every strategy', () => {
    const before = mine();
    const s = study('1. e4 e5 2. Nf3 Nc6 3. Bb5 Nf6 4. O-O', '1. Nf3 Nc6 2. e4 e5 3. Bb5 a6 4. Bxc6');
    for (const conflictStrategy of ['ask', 'keep_existing', 'keep_both_as_sideline', 'overwrite_with_study'] as const) {
      const { repertoire: rep } = commitStudyMerge(before, s, options('white', { conflictStrategy }), [], context);
      for (const node of Object.values(before.nodes)) {
        const after = rep.nodes[node.fen];
        if (node.card && after) expect(after.card).toBe(node.card);
      }
      expectSound(rep);
    }
  });

  it('lists only the positions that became trainable just now', () => {
    const s = study('1. e4 e5 2. Nf3 Nc6 3. Bb5 Nf6 4. O-O Nxe4 5. d4');
    const before = mine();
    const { newTrainableNodes, repertoire: rep } = commitStudyMerge(before, s, options('white'), [], context);
    expect(newTrainableNodes.map((n) => n.edges[0]!.san)).toEqual(['O-O', 'd4']);
    for (const n of newTrainableNodes) {
      expect(rep.nodes[n.fen]).toBe(n);
      expect(before.nodes[n.fen]).toBeUndefined();
    }
  });

  it('counts preserved cards and new positions', () => {
    const { summary } = commitStudyMerge(mine(), study('1. e4 e5 2. Nf3 Nc6 3. Bb5 Nf6'), options('white'), [], context);
    expect(summary).toMatchObject({ preservedFsrsCardsCount: 3, newPositionsCount: 1, conflicts: [] });
  });

  it('fills missing comments, marks and drawings but never replaces yours', () => {
    const s = study('1. e4! { theirs } e5 2. Nf3?! { theirs [%cal Gg1f3] } Nc6 3. Bb5?! a6');
    const { repertoire: rep } = commitStudyMerge(mine(), s, options('white'), [], context);
    const [e4] = rep.nodes[START]!.edges;
    expect(e4).toMatchObject({ comment: 'theirs', commentAt: NOW.getTime(), nags: [1] });
    const [nf3] = rep.nodes[fenAfter('e4', 'e5')]!.edges;
    expect(nf3).toMatchObject({ comment: 'mine', nags: [6], annotations: { arrows: [{ orig: 'g1', dest: 'f3' }] } });
    expect(nf3).not.toHaveProperty('commentAt');
    expect(rep.nodes[fenAfter('e4', 'e5', 'Nf3', 'Nc6')]!.edges[0]!.nags).toEqual([1]);
  });

  it('changes nothing in its inputs', () => {
    const rep = mine();
    const s = study('1. d4 d5', '1. e4 e5 2. Nf3 { x } d6 3. d4');
    const copies = structuredClone([rep, s]);
    previewStudyMerge(rep, s, options('white'));
    commitStudyMerge(rep, s, options('white', { conflictStrategy: 'overwrite_with_study' }));
    expect([rep, s]).toEqual(copies);
  });

  it('importing the same study twice adds nothing the second time', () => {
    const s = parseStudyPgn(fixture('eiZ1Cmyl'));
    const o = options('white');
    const first = commitStudyMerge(empty('white'), s, o, [], context).repertoire;
    const second = commitStudyMerge(first, s, o, [], context);
    expect(second.summary).toMatchObject({ newPositionsCount: 0, transpositionMergesCount: 0, conflicts: [] });
    expect(second.repertoire).toEqual(first);
  });
});

describe('conflicts', () => {
  const mine = () => reviewed(repertoire('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O *', 'white'));
  const italian = study('1. e4 e5 2. Nf3 Nc6 3. Bc4 { Italian } (3. d4 exd4) Bc5 4. c3 Nf6 5. d4');
  const at = fenAfter('e4', 'e5', 'Nf3', 'Nc6');
  const conflict: RepertoireConflict = {
    fen: at,
    repertoireSide: 'white',
    existingMoveUci: 'f1b5',
    existingMoveSan: 'Bb5',
    incomingMoveUci: 'f1c4',
    incomingMoveSan: 'Bc4',
    incomingComment: 'Italian',
    chapterTitle: 'Ch 1',
  };
  const commit = (resolution?: RepertoireConflict['resolution'], s = italian) =>
    commitStudyMerge(mine(), s, options('white'), resolution ? [{ ...conflict, resolution }] : [], context);

  it('reports the clash in a dry run', () => {
    const preview = previewStudyMerge(mine(), italian, options('white'), context);
    expect(preview).toEqual({
      studyId: 'abcd1234',
      newPositionsCount: 0,
      transpositionMergesCount: 0,
      prunedBranchesCount: 1, // 3. d4 is only a side variation here
      preservedFsrsCardsCount: 3,
      conflicts: [conflict],
    });
  });

  it('keep_existing (also the default when unanswered) leaves the repertoire moves alone', () => {
    for (const r of [commit('keep_existing'), commit()]) {
      expect(sans(r.repertoire, at)).toEqual(['Bb5']);
      expect(r.repertoire.nodes[fenAfter('e4', 'e5', 'Nf3', 'Nc6', 'Bc4')]).toBeUndefined();
      expect(r.summary.conflicts[0]!.resolution).toBe('keep_existing');
      expectSound(r.repertoire);
    }
  });

  it('keep_both adds the study move and its side variations after yours', () => {
    const { repertoire: rep, droppedReviewedCardsCount } = commit('keep_both');
    expect(sans(rep, at)).toEqual(['Bb5', 'Bc4', 'd4']);
    expect(rep.deletedEdges).toBeUndefined();
    expect(droppedReviewedCardsCount).toBe(0);
    expectSound(rep);
  });

  it('use_incoming replaces your move, records the deletion and removes what only it led to', () => {
    const before = mine();
    const { repertoire: rep, droppedReviewedCardsCount } = commit('use_incoming');
    expect(sans(rep, at)).toEqual(['Bc4', 'd4']);
    expect(rep.nodes[at]!.card).toEqual(before.nodes[at]!.card);
    expect(rep.nodes[at]!.edgeOrderAt).toBe(NOW.getTime());
    expect(rep.deletedEdges).toEqual({ [`${at}|f1b5`]: NOW.getTime() });
    expect(rep.nodes[fenAfter('e4', 'e5', 'Nf3', 'Nc6', 'Bb5')]).toBeUndefined();
    expect(droppedReviewedCardsCount).toBe(2); // 4. Ba4 and 5. O-O
    expectSound(rep);
  });

  it('use_incoming replaces your move even if the study also mentions it', () => {
    const s = study('1. e4 e5 2. Nf3 Nc6 3. Bc4 (3. Bb5 d6) Bc5');
    const { repertoire: rep } = commit('use_incoming', s);
    expect(sans(rep, at)).toEqual(['Bc4']);
    expect(rep.nodes[fenAfter('e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'd6')]).toBeUndefined();
    expectSound(rep);
  });

  it('use_incoming keeps positions that are still reachable another way', () => {
    const rep = reviewed(repertoire('1. e4 e5 2. Nf3 (2. Bc4 Nc6 3. Nf3 Bc5 4. c3) Nc6 3. Bc4 Bc5 4. c3 *', 'white'));
    const shared = fenAfter('e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5');
    const s = study('1. e4 e5 2. Nc3 Nf6');
    const { repertoire: out } = commitStudyMerge(rep, s, options('white', { conflictStrategy: 'overwrite_with_study' }), [], context);
    expect(sans(out, fenAfter('e4', 'e5'))).toEqual(['Nc3', 'Bc4']);
    expect(out.nodes[shared]!.card).toBe(rep.nodes[shared]!.card);
    expectSound(out);
  });

  it('accepts answers as a map too', () => {
    const { repertoire: rep } = commitStudyMerge(
      mine(), italian, options('white'), { [conflictKey(conflict)]: 'keep_both' }, context,
    );
    expect(sans(rep, at)).toEqual(['Bb5', 'Bc4', 'd4']);
  });

  it('a single answer overrides the overall strategy', () => {
    const o = options('white', { conflictStrategy: 'overwrite_with_study' });
    const { repertoire: rep } = commitStudyMerge(mine(), italian, o, [{ ...conflict, resolution: 'keep_existing' }], context);
    expect(sans(rep, at)![0]).toBe('Bb5');
  });

  it('is no conflict when you already play the move, as first choice or sideline', () => {
    const rep = repertoire('1. e4 e5 2. Nf3 Nc6 3. Bb5 (3. Bc4) a6 *', 'white');
    expect(previewStudyMerge(rep, italian, options('white')).conflicts).toEqual([]);
  });

  it('never reports opponent moves as conflicts', () => {
    const rep = repertoire('1. e4 e5 2. Nf3 Nc6 *', 'black');
    const s = study('1. d4 d5 2. c4 e6', '1. e4 e5 2. Bc4 Nf6');
    const { repertoire: out, summary } = commitStudyMerge(rep, s, options('black'), [], context);
    expect(summary.conflicts).toEqual([]);
    expect(sans(out, START)).toEqual(['e4', 'd4']);
  });

  it('lists conflicts hidden behind an undecided one, so all can be answered at once', () => {
    const rep = repertoire('1. e4 (1. d4 d5 2. c4) e5 2. Nf3 Nc6 *', 'white');
    const s = study('1. Nf3 Nc6 2. d4 d5 3. g3', '1. c4 d5 2. d4 c6');
    // 1. Nf3 Nc6 2. e4 e5 would transpose into 2. Nf3 Nc6, where nothing is recorded: no second conflict there.
    const preview = previewStudyMerge(rep, s, options('white'));
    expect(preview.conflicts.map((c) => c.incomingMoveSan)).toEqual(['Nf3', 'c4']);

    const deep = repertoire('1. d4 Nf6 2. c4 e6 3. Nc3 *', 'white');
    const viaC4 = study('1. c4 Nf6 2. d4 e6 3. Nf3');
    const first = previewStudyMerge(deep, viaC4, options('white'));
    expect(first.conflicts.map((c) => `${c.existingMoveSan}/${c.incomingMoveSan}`)).toEqual(['d4/c4', 'Nc3/Nf3']);
    expect(first.newPositionsCount).toBe(0); // nothing accepted yet
    const answers = first.conflicts.map((c) => ({ ...c, resolution: 'keep_both' as const }));
    const answered = previewStudyMerge(deep, viaC4, options('white'), { resolutions: answers });
    expect(answered.newPositionsCount).toBe(3);
    const { summary } = commitStudyMerge(deep, viaC4, options('white'), answers);
    expect(summary).toEqual(answered);
  });
});

describe('real studies', () => {
  const morra = parseStudyPgn(fixture('dfohWgXs'));
  const najdorf = parseStudyPgn(fixture('j43moXo6'));

  it('imports the Najdorf study into a sound graph that exports and re-imports', () => {
    const { repertoire: rep, summary, disconnectedStartFens } = commitStudyMerge(
      empty('black'),
      najdorf,
      options('black', { selectedChapterIndices: [1, 2, 3, 4], maxPlyDepth: 22, stripModelGames: true }),
      [],
      context,
    );
    expectSound(rep);
    expect(disconnectedStartFens).toEqual([]);
    expect(Object.keys(rep.nodes)).toHaveLength(summary.newPositionsCount + 1);
    expect(summary.newPositionsCount).toBeGreaterThan(200);

    const back = repertoire(exportRepertoireToPgn(rep), 'black');
    const edges = (r: Repertoire) =>
      Object.values(r.nodes).flatMap((n) => n.edges.map((e) => `${n.fen}|${e.uci}|${JSON.stringify(e.annotations)}`)).sort();
    expect(edges(back)).toEqual(edges(rep));
  });

  it('connects Smith-Morra chapters that start from a custom position to the opening moves', () => {
    const o = options('white', { includeCustomStartFens: true });
    const { repertoire: rep, disconnectedStartFens } = commitStudyMerge(empty('white'), morra, o, [], context);
    expectSound(rep);
    const starts = new Set(morra.chapters.filter((c) => c.isCustomStartFen).map((c) => normalizeFen(c.startingFen)));
    expect(starts.size).toBe(13);
    expect(disconnectedStartFens.length).toBeLessThan(starts.size / 2);
    for (const fen of disconnectedStartFens) expect(starts.has(fen)).toBe(true);
  });

  it('does not teach White the Siberian Trap blunders from the quiz chapter', () => {
    const o = options('white', { includeCustomStartFens: true, selectedChapterIndices: [2] });
    const { summary, repertoire: rep } = commitStudyMerge(empty('white'), morra, o, [], context);
    expect(summary.newPositionsCount).toBe(0);
    expect(summary.prunedBranchesCount).toBeGreaterThan(0);
    expect(Object.keys(rep.nodes)).toEqual([START]);
  });
});

it('refuses to merge into a repertoire for the other color', () => {
  expect(() => commitStudyMerge(empty('black'), study('1. e4'), options('white'))).toThrow(/not a white repertoire/);
});
