import { describe, expect, it } from 'vitest';
import {
  PgnParseError,
  compilePgnToRepertoire,
  exportRepertoireToPgn,
  normalizeFen,
  parseComment,
} from '../../src/core/pgnCompiler';
import { toNormalizedFen } from '../../src/core/types';
import type { NormalizedFen, Repertoire } from '../../src/core/types';

const NOW = new Date('2026-03-01T12:00:00.000Z');
const START = normalizeFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
const compile = (pgn: string, color: 'w' | 'b' = 'w') =>
  compilePgnToRepertoire(pgn, 'Test', color, { id: 'rep-1', now: NOW });

/** Structure comparison independent of cards / ids / timestamps. */
function shape(rep: Repertoire) {
  const out: Record<string, unknown> = {};
  for (const [fen, node] of Object.entries(rep.nodes)) {
    out[fen] = {
      turn: node.turn,
      edges: [...node.edges]
        .sort((a, b) => a.uci.localeCompare(b.uci))
        .map((e) => ({
          uci: e.uci,
          san: e.san,
          nextFen: e.nextFen,
          nags: e.nags,
          comment: e.comment,
          arrows: [...e.annotations.arrows].sort((a, b) => (a.orig + a.dest).localeCompare(b.orig + b.dest)),
          circles: [...e.annotations.circles].sort((a, b) => a.square.localeCompare(b.square)),
        })),
    };
  }
  return out;
}

describe('normalizeFen', () => {
  it('strips halfmove and fullmove clocks', () => {
    expect(normalizeFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 12 34')).toBe(
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -',
    );
  });

  it('replaces a pseudo en-passant square (no legal capture) with "-"', () => {
    // After 1.e4 many tools write "e3", but black has no pawn on d4/f4 to capture.
    expect(normalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1')).toBe(
      'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -',
    );
    // Plain 4-field normalization (types.ts) would have kept the pseudo square:
    expect(toNormalizedFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1')).toContain('e3');
  });

  it('keeps the en-passant square when a legal capture exists', () => {
    const fen = 'rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 3';
    expect(normalizeFen(fen)).toBe('rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3');
  });

  it('drops an en-passant square that is pinned (capture would be illegal)', () => {
    // Black pawn d4 could take e3 e.p., but its king on a4... the rook on h4 pins it along rank 4.
    const fen = '8/8/8/8/k2pP2R/8/8/4K3 b - e3 0 1';
    expect(normalizeFen(fen)).toBe('8/8/8/8/k2pP2R/8/8/4K3 b - -');
  });

  it('treats an inconsistent en-passant field as absent', () => {
    expect(normalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e6 0 1')).toMatch(/ -$/);
  });

  it('accepts 4-field input and rejects garbage', () => {
    expect(normalizeFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -')).toBe(START);
    expect(() => normalizeFen('rnbqkbnr/pppppppp w')).toThrow();
    expect(() => normalizeFen('not a fen at all')).toThrow();
  });

  it('is idempotent', () => {
    const once = normalizeFen('rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 3');
    expect(normalizeFen(once)).toBe(once);
  });
});

describe('parseComment', () => {
  it('extracts arrows and circles and strips all [%...] tags', () => {
    const r = parseComment('Fight for the centre [%cal Ge2e4,Rd7d5,Bg1f3] [%csl Ge4,Rd5] [%clk 0:03:00] now');
    expect(r.text).toBe('Fight for the centre now');
    expect(r.annotations.arrows).toEqual([
      { orig: 'e2', dest: 'e4', brush: 'green' },
      { orig: 'd7', dest: 'd5', brush: 'red' },
      { orig: 'g1', dest: 'f3', brush: 'blue' },
    ]);
    expect(r.annotations.circles).toEqual([
      { square: 'e4', brush: 'green' },
      { square: 'd5', brush: 'red' },
    ]);
  });

  it('ignores malformed items and dedupes', () => {
    const r = parseComment('[%cal Ge2e4,Ge2e4,Xa1a2,Ge9e4] [%csl Gz9]');
    expect(r.annotations.arrows).toEqual([{ orig: 'e2', dest: 'e4', brush: 'green' }]);
    expect(r.annotations.circles).toEqual([]);
    expect(r.text).toBe('');
  });
});

describe('compilePgnToRepertoire — parsing', () => {
  it('builds a linear line with correct edges', () => {
    const rep = compile('1. e4 e5 2. Nf3 Nc6 *');
    expect(rep.rootFen).toBe(START);
    expect(rep.id).toBe('rep-1');
    expect(rep.color).toBe('w');
    expect(rep.updatedAt).toBe(NOW.getTime());
    expect(Object.keys(rep.nodes)).toHaveLength(5);
    const root = rep.nodes[START]!;
    expect(root.turn).toBe('w');
    expect(root.edges).toHaveLength(1);
    expect(root.edges[0]).toMatchObject({ uci: 'e2e4', san: 'e4', nags: [] });
  });

  it('parses nested variations as alternatives to the preceding move', () => {
    const rep = compile('1. e4 e5 (1... c5 2. Nf3 (2. c3 d5) 2... d6) 2. Nf3 *');
    const afterE4 = rep.nodes[rep.nodes[START]!.edges[0]!.nextFen]!;
    expect(afterE4.edges.map((e) => e.san).sort()).toEqual(['c5', 'e5']);
    const afterC5 = rep.nodes[afterE4.edges.find((e) => e.san === 'c5')!.nextFen]!;
    expect(afterC5.edges.map((e) => e.san).sort()).toEqual(['Nf3', 'c3']);
    const afterNf3 = rep.nodes[afterC5.edges.find((e) => e.san === 'Nf3')!.nextFen]!;
    expect(afterNf3.edges.map((e) => e.san)).toEqual(['d6']);
    const afterC3 = rep.nodes[afterC5.edges.find((e) => e.san === 'c3')!.nextFen]!;
    expect(afterC3.edges.map((e) => e.san)).toEqual(['d5']);
    const afterE5 = rep.nodes[afterE4.edges.find((e) => e.san === 'e5')!.nextFen]!;
    expect(afterE5.edges.map((e) => e.san)).toEqual(['Nf3']);
  });

  it('parses symbolic and numeric NAGs', () => {
    const rep = compile('1. e4! e5? 2. Nf3!! Nc6?? 3. Bb5!? a6?! 4. Ba4 $1 b5 $2 $6 *');
    const edgeSan = (san: string) =>
      Object.values(rep.nodes).flatMap((n) => n.edges).find((e) => e.san === san)!;
    expect(edgeSan('e4').nags).toEqual([1]);
    expect(edgeSan('e5').nags).toEqual([2]);
    expect(edgeSan('Nf3').nags).toEqual([3]);
    expect(edgeSan('Nc6').nags).toEqual([4]);
    expect(edgeSan('Bb5').nags).toEqual([5]);
    expect(edgeSan('a6').nags).toEqual([6]);
    expect(edgeSan('Ba4').nags).toEqual([1]);
    expect(edgeSan('b5').nags).toEqual([2, 6]);
  });

  it('parses comments and visual tags, keeping a clean display comment', () => {
    const rep = compile(
      '1. e4 {Best by test [%cal Ge2e4,Rd7d5] [%csl Ge4]} e5 ; line comment [%csl Rd5]\n 2. Nf3 *',
    );
    const e4 = rep.nodes[START]!.edges[0]!;
    expect(e4.comment).toBe('Best by test');
    expect(e4.annotations.arrows).toEqual([
      { orig: 'e2', dest: 'e4', brush: 'green' },
      { orig: 'd7', dest: 'd5', brush: 'red' },
    ]);
    expect(e4.annotations.circles).toEqual([{ square: 'e4', brush: 'green' }]);
    const e5 = rep.nodes[e4.nextFen]!.edges[0]!;
    expect(e5.comment).toBe('line comment');
    expect(e5.annotations.circles).toEqual([{ square: 'd5', brush: 'red' }]);
  });

  it('handles castling (0-0), promotion and compact move numbers', () => {
    const rep = compile('[FEN "4k3/P7/8/8/8/8/8/4K2R w K - 0 1"]\n\n1.a8=Q+ Kd7 2.0-0 *');
    const root = rep.nodes[rep.rootFen]!;
    expect(root.edges[0]!.uci).toBe('a7a8q');
    const second = rep.nodes[rep.nodes[root.edges[0]!.nextFen]!.edges[0]!.nextFen]!;
    expect(second.edges[0]).toMatchObject({ san: 'O-O', uci: 'e1g1' });
  });

  it('starts from a [FEN] tag and normalizes its pseudo en-passant square', () => {
    const rep = compile(
      '[SetUp "1"]\n[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1"]\n\n1... e5 2. Nf3 *',
      'b',
    );
    expect(rep.rootFen).toBe('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -');
    expect(rep.nodes[rep.rootFen]!.turn).toBe('b');
  });

  it('merges multiple games into one repertoire', () => {
    const rep = compile('[Event "A"]\n\n1. e4 e5 *\n\n[Event "B"]\n\n1. e4 c5 1-0\n');
    const afterE4 = rep.nodes[rep.nodes[START]!.edges[0]!.nextFen]!;
    expect(rep.nodes[START]!.edges).toHaveLength(1);
    expect(afterE4.edges.map((e) => e.san).sort()).toEqual(['c5', 'e5']);
  });

  it('throws PgnParseError on illegal moves and malformed structure', () => {
    expect(() => compile('1. e4 e4')).toThrow(PgnParseError);
    expect(() => compile('1. e4 e5 (2. Nf3')).toThrow(PgnParseError);
    expect(() => compile('1. e4 e5 ) 2. Nf3')).toThrow(PgnParseError);
    expect(() => compile('(1. e4) e5')).toThrow(PgnParseError);
    expect(() => compile('')).toThrow(PgnParseError);
    expect(() => compile('1. e4 @@')).toThrow(PgnParseError);
  });
});

describe('compilePgnToRepertoire — transposition merging', () => {
  // Scotch (3.d4 exd4 4.Nxd4) reached through the Center Game move order.
  const PGN = `
    1. e4 e5 2. Nf3 (2. d4 exd4 3. Nf3 Nc6 4. Nxd4 Bc5 {via Center Game order} $1)
      2... Nc6 3. d4 exd4 4. Nxd4 Nf6 {Scotch, Schmidt} *`;

  it('merges the same position reached via different move orders into ONE node', () => {
    const rep = compile(PGN);
    const all = Object.values(rep.nodes);
    // Position after 4.Nxd4: exactly one node, holding both continuations.
    const pos = all.find(
      (n) => n.edges.some((e) => e.san === 'Nf6') && n.edges.some((e) => e.san === 'Bc5'),
    )!;
    expect(pos).toBeDefined();
    expect(pos.turn).toBe('b');
    expect(all.filter((n) => n.edges.some((e) => e.san === 'Nf6'))).toHaveLength(1);
    expect(all.filter((n) => n.edges.some((e) => e.san === 'Bc5'))).toHaveLength(1);

    // The position after 3...exd4 / 3...Nc6 (Center Game order) is also one node, reached by two edges.
    const beforeNxd4 = all.find((n) => n.edges.some((e) => e.nextFen === pos.fen))!;
    expect(beforeNxd4.edges).toHaveLength(1); // Nxd4 edge deduplicated by uci
    const incoming = all.flatMap((n) => n.edges).filter((e) => e.nextFen === beforeNxd4.fen);
    expect(incoming.map((e) => e.uci).sort()).toEqual(['b8c6', 'e5d4']);

    // 9 main-line positions + 3 Center-Game-only positions + the Bc5 leaf.
    expect(all).toHaveLength(13);
  });

  it('deduplicates edges by uci and unions nags and annotations', () => {
    const rep = compile(
      `1. e4! {[%cal Ge2e4]} e5 *

       1. e4 {main [%cal Re2e4] [%csl Ge4]} $5 e5 *`,
    );
    const root = rep.nodes[START]!;
    expect(root.edges).toHaveLength(1);
    expect(root.edges[0]!.nags).toEqual([1, 5]);
    expect(root.edges[0]!.annotations.arrows).toEqual([
      { orig: 'e2', dest: 'e4', brush: 'green' },
      { orig: 'e2', dest: 'e4', brush: 'red' },
    ]);
    expect(root.edges[0]!.annotations.circles).toEqual([{ square: 'e4', brush: 'green' }]);
    expect(root.edges[0]!.comment).toBe('main');
  });

  it('merges positions regardless of pseudo en-passant squares', () => {
    // Same position, one tagged with a pseudo e3 square and one without.
    const a = compile('[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1"]\n\n1... e5 *', 'b');
    const b = compile('[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"]\n\n1... e5 *', 'b');
    expect(a.rootFen).toBe(b.rootFen);
    expect(Object.keys(a.nodes)).toEqual(Object.keys(b.nodes));
  });

  it('keeps FEN keys 4-field and consistent with nextFen', () => {
    const rep = compile(PGN);
    for (const [key, node] of Object.entries(rep.nodes)) {
      expect(key.split(' ')).toHaveLength(4);
      expect(node.fen).toBe(key);
      for (const e of node.edges) expect(rep.nodes[e.nextFen as NormalizedFen]).toBeDefined();
    }
  });

  it('merges a Najdorf transposition (Open Sicilian move orders)', () => {
    const rep = compile(
      `1. e4 c5 2. Nf3 (2. Nc3 d6 3. Nf3 Nf6 4. d4 cxd4 5. Nxd4 a6)
         2... d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6 *`,
      'b',
    );
    const all = Object.values(rep.nodes);
    // 5...a6 is reached through both move orders -> a single leaf node.
    expect(all.filter((n) => n.edges.length === 0)).toHaveLength(1);
    // 11 main-line positions + 6 positions only reached through the 2.Nc3 order
    // (the final position before 5...a6 coincides with the main line).
    expect(all).toHaveLength(17);
    // The position before 5...a6 is reached by two different edges (5.Nc3 and 5.Nxd4).
    const before = all.find((n) => n.edges.some((e) => e.san === 'a6'))!;
    const incoming = all.flatMap((n) => n.edges).filter((e) => e.nextFen === before.fen);
    expect(incoming.map((e) => e.uci).sort()).toEqual(['b1c3', 'f3d4']);
  });
});

describe('compilePgnToRepertoire — FSRS cards', () => {
  it('initializes cards only on trainable nodes (turn === color && has edges)', () => {
    const rep = compile('1. e4 e5 2. Nf3 Nc6 *', 'w');
    for (const node of Object.values(rep.nodes)) {
      const trainable = node.turn === 'w' && node.edges.length > 0;
      expect(node.card !== undefined).toBe(trainable);
    }
    const root = rep.nodes[START]!;
    expect(root.card).toMatchObject({
      nodeFen: START,
      repertoireId: 'rep-1',
      lastReviewMs: 0,
      lapses: 0,
      consecutiveColdHits: 0,
      due: NOW.toISOString(),
    });
    expect(JSON.parse(JSON.stringify(root.card))).toEqual(root.card); // JSON-safe
  });

  it('trains the black side when color is "b"', () => {
    const rep = compile('1. e4 e5 2. Nf3 Nc6 *', 'b');
    const withCards = Object.values(rep.nodes).filter((n) => n.card);
    expect(withCards).toHaveLength(2);
    expect(withCards.every((n) => n.turn === 'b')).toBe(true);
  });

  it('does not create a card on leaf nodes', () => {
    const rep = compile('1. e4 *', 'b');
    const leaf = Object.values(rep.nodes).find((n) => n.edges.length === 0)!;
    expect(leaf.card).toBeUndefined();
  });
});

describe('exportRepertoireToPgn', () => {
  it('exports main line, variations, NAGs and comments', () => {
    const rep = compile('1. e4! e5 {Open game [%cal Ge2e4]} (1... c5 2. Nf3) 2. Nf3 *');
    const pgn = exportRepertoireToPgn(rep);
    expect(pgn).toContain('[Event "Test"]');
    expect(pgn).toContain('[VenomRepColor "w"]');
    expect(pgn).not.toContain('[FEN');
    expect(pgn).toContain('1. e4!');
    expect(pgn).toContain('(1... c5 2. Nf3)');
    expect(pgn).toMatch(/\{Open game \[%cal Ge2e4\]\}/);
    expect(pgn.trim().endsWith('*')).toBe(true);
  });

  it('round-trips structure (nodes, edges, nags, comments, annotations)', () => {
    const src = `
      1. e4 e5 2. Nf3 (2. d4 exd4 3. Nf3 Nc6 4. Nxd4 Bc5) 2... Nc6 3. d4 exd4 4. Nxd4 Nf6
        {Scotch [%cal Rd4c6] [%csl Ge4]}
        (4... Bc5 $1 5. Be3 Qf6!? (5... Bxd4 6. Bxd4))
        *`;
    const rep = compile(src);
    const out = compile(exportRepertoireToPgn(rep));
    expect(shape(out)).toEqual(shape(rep));
    expect(out.rootFen).toBe(rep.rootFen);
  });

  it('round-trips a repetition cycle without looping forever', () => {
    const rep = compile('1. Nf3 Nf6 2. Ng1 Ng8 3. e4 *');
    const pgn = exportRepertoireToPgn(rep);
    expect(shape(compile(pgn))).toEqual(shape(rep));
  });

  it('writes [SetUp]/[FEN] and black-first numbering for non-standard roots', () => {
    const rep = compile(
      '[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1"]\n\n1... e5 (1... c5 2. Nf3) 2. Nf3 *',
      'b',
    );
    const pgn = exportRepertoireToPgn(rep);
    expect(pgn).toContain('[SetUp "1"]');
    expect(pgn).toContain(`[FEN "${rep.rootFen} 0 1"]`);
    expect(pgn).toContain('1... e5');
    expect(shape(compile(pgn, 'b'))).toEqual(shape(rep));
  });

  it('exports a game with no moves', () => {
    const rep = compile('*');
    expect(exportRepertoireToPgn(rep).trim().endsWith('*')).toBe(true);
  });
});
