import { describe, expect, it } from 'vitest';
import { compilePgnToRepertoire } from '../../core/pgnCompiler';
import { deletedEdgeKey, toNormalizedFen } from '../../core/types';
import type { NormalizedFen } from '../../core/types';
import {
  addLineToRepertoire,
  countMovesRemovedByDelete,
  createBlankRepertoire,
  deleteEdge,
  promoteEdge,
  renameRepertoire,
  STANDARD_START_FEN,
} from './repertoireEdits';

const NOW = new Date('2026-01-01T00:00:00Z');
const START = toNormalizedFen(STANDARD_START_FEN);
const AFTER_E4 = toNormalizedFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');

describe('createBlankRepertoire', () => {
  it('creates a repertoire with only the start position', () => {
    const rep = createBlankRepertoire('My Caro', 'b', { id: 'r1', now: NOW });
    expect(rep).toMatchObject({ id: 'r1', name: 'My Caro', color: 'b', rootFen: START, updatedAt: NOW.getTime() });
    expect(Object.keys(rep.nodes)).toEqual([START]);
    expect(rep.nodes[START]!.edges).toEqual([]);
  });

  it('falls back to a default name', () => {
    expect(createBlankRepertoire('  ', 'w').name).toBe('New White Repertoire');
  });
});

describe('addLineToRepertoire', () => {
  it('adds a new line and creates cards on the owner-to-move positions', () => {
    const rep = createBlankRepertoire('W', 'w', { id: 'w1', now: NOW });
    const res = addLineToRepertoire(rep, STANDARD_START_FEN, ['e2e4', 'c7c5', 'g1f3'], NOW);
    expect(res.addedMoves).toBe(3);
    expect(res.sanLine).toEqual(['e4', 'c5', 'Nf3']);
    const root = res.repertoire.nodes[START]!;
    expect(root.edges.map((e) => e.san)).toEqual(['e4']);
    expect(root.card?.repertoireId).toBe('w1');
    // Black to move after 1.e4: not trainable for a White repertoire.
    expect(res.repertoire.nodes[AFTER_E4]!.card).toBeUndefined();
    expect(Object.keys(res.repertoire.nodes)).toHaveLength(4);
    // input untouched
    expect(rep.nodes[START]!.edges).toHaveLength(0);
  });

  it('follows existing moves and appends new ones as sidelines', () => {
    const rep = compilePgnToRepertoire('1. e4 c5 2. Nf3 *', 'W', 'w', { id: 'w2', now: NOW });
    const res = addLineToRepertoire(rep, STANDARD_START_FEN, ['e2e4', 'c7c5', 'c2c3'], NOW);
    expect(res.addedMoves).toBe(1);
    const afterC5 = rep.nodes[AFTER_E4]!.edges[0]!.nextFen;
    expect(res.repertoire.nodes[afterC5]!.edges.map((e) => e.san)).toEqual(['Nf3', 'c3']);
  });

  it('reports nothing added when the line already exists', () => {
    const rep = compilePgnToRepertoire('1. e4 c5 *', 'W', 'w', { now: NOW });
    const res = addLineToRepertoire(rep, STANDARD_START_FEN, ['e2e4', 'c7c5'], NOW);
    expect(res.addedMoves).toBe(0);
    expect(res.repertoire).toBe(rep);
  });

  it('refuses a start position that is not in the repertoire', () => {
    const rep = createBlankRepertoire('W', 'w');
    const res = addLineToRepertoire(rep, 'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1', ['d7d5']);
    expect(res.addedMoves).toBe(0);
    expect(res.error).toMatch(/not in the repertoire/);
  });

  it('stops at the first illegal move', () => {
    const rep = createBlankRepertoire('W', 'w');
    const res = addLineToRepertoire(rep, STANDARD_START_FEN, ['e2e4', 'e2e4'], NOW);
    expect(res.addedMoves).toBe(1);
    expect(res.sanLine).toEqual(['e4']);
  });
});

describe('promoteEdge', () => {
  it('moves a sideline to the front', () => {
    const rep = compilePgnToRepertoire('1. e4 (1. d4) (1. c4) *', 'W', 'w', { now: NOW });
    const next = promoteEdge(rep, START, 'c2c4');
    expect(next.nodes[START]!.edges.map((e) => e.san)).toEqual(['c4', 'e4', 'd4']);
    expect(rep.nodes[START]!.edges.map((e) => e.san)).toEqual(['e4', 'd4', 'c4']);
  });

  it('records when the order changed, so sync keeps it over older copies', () => {
    const rep = compilePgnToRepertoire('1. e4 (1. d4) *', 'W', 'w', { now: NOW });
    expect(rep.nodes[START]!.edgeOrderAt).toBeUndefined();
    const before = Date.now();
    const next = promoteEdge(rep, START, 'd2d4');
    expect(next.nodes[START]!.edgeOrderAt).toBeGreaterThanOrEqual(before);
    expect(next.nodes[START]!.edgeOrderAt).toBe(next.updatedAt);
  });

  it('is a no-op for the main line or unknown moves', () => {
    const rep = compilePgnToRepertoire('1. e4 (1. d4) *', 'W', 'w', { now: NOW });
    expect(promoteEdge(rep, START, 'e2e4')).toBe(rep);
    expect(promoteEdge(rep, START, 'a2a3')).toBe(rep);
  });
});

describe('deleteEdge', () => {
  it('removes a branch and every position only it reached', () => {
    const rep = compilePgnToRepertoire('1. e4 c5 2. Nf3 (2. c3 d5) *', 'W', 'w', { now: NOW });
    const afterC5 = rep.nodes[AFTER_E4]!.edges[0]!.nextFen;
    expect(countMovesRemovedByDelete(rep, afterC5, 'c2c3')).toBe(2);
    const { repertoire: next, removedPositions } = deleteEdge(rep, afterC5, 'c2c3');
    expect(removedPositions).toBe(2);
    expect(next.nodes[afterC5]!.edges.map((e) => e.san)).toEqual(['Nf3']);
    expect(Object.keys(next.nodes)).toHaveLength(Object.keys(rep.nodes).length - 2);
  });

  it('keeps positions that are still reached by a transposition', () => {
    // 1.Nf3 d5 2.d4 and 1.d4 d5 2.Nf3 reach the same position.
    const rep = compilePgnToRepertoire('1. d4 (1. Nf3 d5 2. d4) 1... d5 2. Nf3 *', 'W', 'w', { now: NOW });
    const { repertoire: next } = deleteEdge(rep, START, 'g1f3');
    const shared = rep.nodes[START]!.edges[0]!; // 1.d4
    const afterD5 = rep.nodes[shared.nextFen]!.edges[0]!.nextFen;
    const transposed = rep.nodes[afterD5]!.edges[0]!.nextFen;
    expect(next.nodes[transposed]).toBeDefined();
  });

  it('drops the card of a position left with no moves', () => {
    const rep = compilePgnToRepertoire('1. e4 *', 'W', 'w', { now: NOW });
    expect(rep.nodes[START]!.card).toBeDefined();
    const { repertoire: next } = deleteEdge(rep, START, 'e2e4');
    expect(next.nodes[START]!.card).toBeUndefined();
    expect(Object.keys(next.nodes) as NormalizedFen[]).toEqual([START]);
  });

  it('records the deleted move and the moves after it, so sync does not bring them back', () => {
    const rep = compilePgnToRepertoire('1. e4 c5 2. Nf3 (2. c3 d5) *', 'W', 'w', { now: NOW });
    const afterC5 = rep.nodes[AFTER_E4]!.edges[0]!.nextFen;
    const afterC3 = rep.nodes[afterC5]!.edges.find((e) => e.uci === 'c2c3')!.nextFen;
    const before = Date.now();
    const { repertoire: next } = deleteEdge(rep, afterC5, 'c2c3');
    expect(Object.keys(next.deletedEdges ?? {}).sort()).toEqual(
      [deletedEdgeKey(afterC5, 'c2c3'), deletedEdgeKey(afterC3, 'd7d5')].sort(),
    );
    expect(Object.values(next.deletedEdges!).every((t) => t >= before && t === next.updatedAt)).toBe(true);

    // A second deletion keeps the first one's record.
    const { repertoire: again } = deleteEdge(next, afterC5, 'g1f3');
    expect(again.deletedEdges![deletedEdgeKey(afterC5, 'c2c3')]).toBe(next.deletedEdges![deletedEdgeKey(afterC5, 'c2c3')]);
    expect(again.deletedEdges![deletedEdgeKey(afterC5, 'g1f3')]).toBeDefined();
  });

  it('preserves pre-existing disconnected custom-FEN study chapters when deleting a root-reachable branch (P0-1)', () => {
    const rep = compilePgnToRepertoire('1. e4 c5 2. Nf3 (2. c3 d5) *', 'W', 'w', { now: NOW });
    const chapterRoot = toNormalizedFen('r1bqkbnr/pp1ppppp/2n5/2p5/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3');
    const chapterChild = toNormalizedFen('r1bqkbnr/pp1ppppp/2n5/1Bp5/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3');
    const withChapter = {
      ...rep,
      nodes: {
        ...rep.nodes,
        [chapterRoot]: {
          fen: chapterRoot,
          turn: 'w' as const,
          edges: [{ uci: 'f1b5', san: 'Bb5', nextFen: chapterChild, nags: [], annotations: { arrows: [], circles: [] } }],
        },
        [chapterChild]: { fen: chapterChild, turn: 'b' as const, edges: [] },
      },
    };
    const afterC5 = rep.nodes[AFTER_E4]!.edges[0]!.nextFen;
    const { repertoire: next, removedPositions } = deleteEdge(withChapter, afterC5, 'c2c3');
    expect(removedPositions).toBe(2);
    // Custom-FEN chapter must remain untouched and NOT tombstoned.
    expect(next.nodes[chapterRoot]).toBeDefined();
    expect(next.nodes[chapterChild]).toBeDefined();
    expect(next.deletedEdges?.[deletedEdgeKey(chapterRoot, 'f1b5')]).toBeUndefined();

    // Deleting an edge inside the custom-FEN chapter prunes only its child, keeping the chapter root and main tree.
    const { repertoire: afterChapterDel, removedPositions: chapterRemoved } = deleteEdge(next, chapterRoot, 'f1b5');
    expect(chapterRemoved).toBe(1);
    expect(afterChapterDel.nodes[chapterRoot]?.edges).toEqual([]);
    expect(afterChapterDel.nodes[chapterChild]).toBeUndefined();
    expect(afterChapterDel.nodes[START]).toBeDefined();
  });
});

describe('renameRepertoire', () => {
  it('trims and ignores empty names', () => {
    const rep = createBlankRepertoire('A', 'w');
    expect(renameRepertoire(rep, '  B  ').name).toBe('B');
    expect(renameRepertoire(rep, '   ')).toBe(rep);
  });
});
