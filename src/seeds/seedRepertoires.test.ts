import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import { dueNodes } from '../core/drillEngine';
import { compilePgnToRepertoire, exportRepertoireToPgn, normalizeFen } from '../core/pgnCompiler';
import { toFsrsCard } from '../core/types';
import type { NormalizedFen, Repertoire } from '../core/types';
import { SEED_REPERTOIRE_SPECS, createSeedRepertoires } from './index';

const FIXED_NOW = new Date('2026-06-01T10:00:00.000Z');

/** Follow a SAN move sequence from `rep.rootFen` and return the final normalized FEN. */
function walkLine(rep: Repertoire, sans: string[]): NormalizedFen {
  let cur = rep.rootFen;
  for (const san of sans) {
    const node = rep.nodes[cur];
    expect(node, `Missing node before move "${san}" at FEN ${cur}`).toBeDefined();
    const edge = node!.edges.find((e) => e.san === san);
    expect(edge, `Missing edge "${san}" from FEN ${cur}`).toBeDefined();
    cur = edge!.nextFen;
  }
  return cur;
}

/** Find all nodes reached by >= 2 distinct `(parentFen, uci)` incoming edges. */
function findTranspositionNodes(rep: Repertoire): Array<{ fen: NormalizedFen; incoming: string[] }> {
  const incomingByTarget = new Map<NormalizedFen, string[]>();
  for (const node of Object.values(rep.nodes)) {
    for (const edge of node.edges) {
      const list = incomingByTarget.get(edge.nextFen) ?? [];
      list.push(`${node.fen} -> ${edge.san}(${edge.uci})`);
      incomingByTarget.set(edge.nextFen, list);
    }
  }
  const result: Array<{ fen: NormalizedFen; incoming: string[] }> = [];
  for (const [fen, incoming] of incomingByTarget.entries()) {
    if (incoming.length >= 2) {
      result.push({ fen, incoming });
    }
  }
  return result;
}

/** Check whether PGN text contains nested `(...)` variations (depth >= 2). */
function hasNestedVariation(pgn: string): boolean {
  let depth = 0;
  let maxDepth = 0;
  let inComment = false;
  for (const ch of pgn) {
    if (ch === '{') {
      inComment = true;
      continue;
    }
    if (ch === '}') {
      inComment = false;
      continue;
    }
    if (inComment) continue;
    if (ch === '(') {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
    } else if (ch === ')') {
      depth -= 1;
    }
  }
  return maxDepth >= 2;
}

describe('seedRepertoires', () => {
  const seeds = createSeedRepertoires(FIXED_NOW);

  it('creates all 4 starter repertoires with expected names, colors, and unique ids', () => {
    expect(seeds).toHaveLength(4);
    expect(seeds.map((r) => [r.name, r.color])).toEqual([
      ['Smith-Morra Gambit', 'w'],
      ['Scotch Gambit', 'w'],
      ['Sicilian Najdorf & Dragon', 'b'],
      ["King's Indian Defense", 'b'],
    ]);

    const ids = new Set(seeds.map((r) => r.id));
    expect(ids.size).toBe(4);
  });

  it('matches direct compilePgnToRepertoire(pgn, name, color) compilation structure', () => {
    for (let i = 0; i < SEED_REPERTOIRE_SPECS.length; i++) {
      const spec = SEED_REPERTOIRE_SPECS[i]!;
      const direct = compilePgnToRepertoire(spec.pgn, spec.name, spec.color, {
        id: spec.id,
        now: FIXED_NOW,
      });
      expect(seeds[i]).toEqual(direct);
    }
  });

  it('gives every seed valid trainable FSRS cards, [%cal] arrows, [%csl] circles, NAGs (!, !?, ?!), comments, nested variations, and transpositions', () => {
    for (let i = 0; i < seeds.length; i++) {
      const rep = seeds[i]!;
      const spec = SEED_REPERTOIRE_SPECS[i]!;

      const nodes = Object.values(rep.nodes);
      const trainable = nodes.filter((n) => n.turn === rep.color && n.edges.length > 0);
      expect(trainable.length).toBeGreaterThan(8);

      for (const node of trainable) {
        expect(node.card).toBeDefined();
        expect(node.card!.nodeFen).toBe(node.fen);
        expect(node.card!.repertoireId).toBe(rep.id);
        const hydrated = toFsrsCard(node.card!);
        expect(hydrated.due).toBeInstanceOf(Date);
        // Verify normalized 4-field FEN loads legally in chess.js
        expect(() => new Chess(`${node.fen} 0 1`)).not.toThrow();
      }

      // All trainable nodes are due immediately upon seeding
      expect(dueNodes(rep, FIXED_NOW).length).toBe(trainable.length);

      const allEdges = nodes.flatMap((n) => n.edges);
      expect(allEdges.some((e) => e.annotations.arrows.length > 0)).toBe(true);
      expect(allEdges.some((e) => e.annotations.circles.length > 0)).toBe(true);
      expect(allEdges.some((e) => typeof e.comment === 'string' && e.comment.length > 0)).toBe(true);

      const allNags = new Set(allEdges.flatMap((e) => e.nags));
      expect(allNags.has(1)).toBe(true); // !
      expect(allNags.has(5)).toBe(true); // !?
      expect(allNags.has(6)).toBe(true); // ?!

      expect(hasNestedVariation(spec.pgn)).toBe(true);

      const transpositions = findTranspositionNodes(rep);
      expect(transpositions.length).toBeGreaterThanOrEqual(1);

      // Export round-trip check
      const exportedPgn = exportRepertoireToPgn(rep);
      const recompiled = compilePgnToRepertoire(exportedPgn, rep.name, rep.color, {
        id: rep.id,
        now: FIXED_NOW,
      });
      expect(Object.keys(recompiled.nodes).sort()).toEqual(Object.keys(rep.nodes).sort());
    }
  });

  it('covers required Esserman theory lines and transpositions in Smith-Morra Gambit (White)', () => {
    const sm = seeds[0]!;

    // 1. Scheveningen Setup: 4...Nc6 5.Nf3 d6 6.Bc4 e6 7.O-O Nf6 8.Qe2 Be7 9.Rd1 e5 10.Be3 O-O 11.Rac1
    // plus 5...e6 6.Bc4 d6 transposition
    const mainSchev = walkLine(sm, [
      'e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3',
      'Nc6', 'Nf3', 'd6', 'Bc4', 'e6', 'O-O', 'Nf6', 'Qe2', 'Be7', 'Rd1', 'e5', 'Be3', 'O-O', 'Rac1',
    ]);
    const altOrderBeforeO_O = walkLine(sm, [
      'e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3',
      'Nc6', 'Nf3', 'e6', 'Bc4', 'd6', 'O-O', 'Nf6', 'Qe2', 'Be7',
    ]);
    const mainBeforeO_O = walkLine(sm, [
      'e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3',
      'Nc6', 'Nf3', 'd6', 'Bc4', 'e6', 'O-O', 'Nf6', 'Qe2', 'Be7',
    ]);
    expect(mainBeforeO_O).toBe(altOrderBeforeO_O);
    expect(sm.nodes[mainSchev]).toBeDefined();

    // 2. Siberian Trap warning (8.Qe2 Ng4! 9.h3 Nd4 10.Nxd4 Qh2#) & prophylactic antidote (8.h3! a6 9.Qe2 Be7 10.Rd1 d6 11.Be3)
    walkLine(sm, [
      'e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3',
      'Nc6', 'Nf3', 'e6', 'Bc4', 'Qc7', 'O-O', 'Nf6', 'h3', 'a6', 'Qe2', 'Be7', 'Rd1', 'd6', 'Be3',
    ]);
    const qe2Fen = walkLine(sm, [
      'e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3',
      'Nc6', 'Nf3', 'e6', 'Bc4', 'Qc7', 'O-O', 'Nf6', 'Qe2',
    ]);
    const ng4Edge = sm.nodes[qe2Fen]!.edges.find((e) => e.san === 'Ng4')!;
    expect(ng4Edge.comment).toContain('Siberian Trap');
    const trapMateFen = walkLine(sm, [
      'e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3',
      'Nc6', 'Nf3', 'e6', 'Bc4', 'Qc7', 'O-O', 'Nf6', 'Qe2', 'Ng4', 'h3', 'Nd4', 'Nxd4', 'Qh2#',
    ]);
    expect(sm.nodes[trapMateFen]).toBeDefined();

    // 3. Pin Defense (...Bg4?) Punishment: 6...Bg4 7.Bxf7+ Kxf7 8.Ng5+ Ke8 9.Qxg4 Nf6 10.Qe6
    const pinPunishFen = walkLine(sm, [
      'e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3',
      'Nc6', 'Nf3', 'd6', 'Bc4', 'Bg4', 'Bxf7+', 'Kxf7', 'Ng5+', 'Ke8', 'Qxg4', 'Nf6', 'Qe6',
    ]);
    expect(sm.nodes[pinPunishFen]).toBeDefined();

    // 4. Taylor / Finegold Defense: 4...e6 5.Nf3 d6 6.Bc4 Nf6 7.O-O Be7 8.Qe2 a6 9.Rd1 Qc7 10.Bf4 (+ 6...a6 transposition)
    const taylorA = walkLine(sm, [
      'e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3',
      'e6', 'Nf3', 'd6', 'Bc4', 'Nf6', 'O-O', 'Be7', 'Qe2', 'a6', 'Rd1', 'Qc7', 'Bf4',
    ]);
    const taylorB = walkLine(sm, [
      'e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3',
      'e6', 'Nf3', 'd6', 'Bc4', 'a6', 'O-O', 'Nf6', 'Qe2', 'Be7', 'Rd1', 'Qc7', 'Bf4',
    ]);
    expect(taylorA).toBe(taylorB);

    // 5. Alapin Transposition: 3...Nf6 4.e5 Nd5 5.Nf3 Nc6 6.Bc4 Nb6 7.Bb3 d5 8.exd6 Qxd6 9.O-O (+ 5...d6 transposition)
    const alapinA = walkLine(sm, [
      'e4', 'c5', 'd4', 'cxd4', 'c3', 'Nf6', 'e5', 'Nd5', 'Nf3', 'Nc6', 'Bc4', 'Nb6', 'Bb3', 'd5', 'exd6', 'Qxd6', 'O-O',
    ]);
    const alapinB = walkLine(sm, [
      'e4', 'c5', 'd4', 'cxd4', 'c3', 'Nf6', 'e5', 'Nd5', 'Nf3', 'd6', 'Bc4', 'Nb6', 'Bb3', 'Nc6', 'exd6', 'Qxd6', 'O-O',
    ]);
    expect(alapinA).toBe(alapinB);
  });

  it('covers required lines and transpositions in Scotch Gambit (White)', () => {
    const scotch = seeds[1]!;
    // 4...Bc5 5.c3 Nf6 6.e5 d5
    walkLine(scotch, ['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4', 'Bc4', 'Bc5', 'c3', 'Nf6', 'e5', 'd5']);

    // Two Knights 4...Nf6 5.e5 d5 6.Bb5 Ne4
    walkLine(scotch, ['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4', 'Bc4', 'Nf6', 'e5', 'd5', 'Bb5', 'Ne4']);

    // Max Lange transposition 4...Bc5 5.O-O Nf6 6.e5 d5 === 4...Nf6 5.O-O Bc5 6.e5 d5
    const maxLangeA = walkLine(scotch, ['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4', 'Bc4', 'Bc5', 'O-O', 'Nf6', 'e5', 'd5']);
    const maxLangeB = walkLine(scotch, ['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4', 'Bc4', 'Nf6', 'O-O', 'Bc5', 'e5', 'd5']);
    expect(maxLangeA).toBe(maxLangeB);
  });

  it('covers required lines and transpositions in Sicilian Najdorf & Dragon (Black)', () => {
    const sicilian = seeds[2]!;
    // 6.Bg5 e6 7.f4
    walkLine(sicilian, ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6', 'Bg5', 'e6', 'f4']);
    // English Attack 6.Be3 e5 + transposition
    const engA = walkLine(sicilian, ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6', 'Be3', 'e5', 'Nb3', 'Be6', 'f3', 'Be7', 'Qd2', 'O-O']);
    const engB = walkLine(sicilian, ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6', 'Be3', 'e5', 'Nb3', 'Be6', 'Qd2', 'Be7', 'f3', 'O-O']);
    expect(engA).toBe(engB);
    // 6.Bc4 e6
    walkLine(sicilian, ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6', 'Bc4', 'e6', 'Bb3', 'b5']);
    // Dragon 5...g6 Yugoslav Attack + transposition
    const dragonA = walkLine(sicilian, ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'g6', 'Be3', 'Bg7', 'f3', 'O-O', 'Qd2', 'Nc6']);
    const dragonB = walkLine(sicilian, ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'g6', 'Be3', 'Bg7', 'f3', 'Nc6', 'Qd2', 'O-O']);
    expect(dragonA).toBe(dragonB);
  });

  it("covers required lines and transpositions in King's Indian Defense (Black)", () => {
    const kid = seeds[3]!;
    // Classical Mar del Plata 5.Nf3 O-O 6.Be2 e5 7.O-O Nc6 8.d5 Ne7 + 5.Be2 transposition
    const marDelPlataA = walkLine(kid, ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'Bg7', 'e4', 'd6', 'Nf3', 'O-O', 'Be2', 'e5', 'O-O', 'Nc6', 'd5', 'Ne7']);
    const marDelPlataB = walkLine(kid, ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'Bg7', 'e4', 'd6', 'Be2', 'O-O', 'Nf3', 'e5', 'O-O', 'Nc6', 'd5', 'Ne7']);
    expect(marDelPlataA).toBe(marDelPlataB);

    // Samisch 5.f3
    walkLine(kid, ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'Bg7', 'e4', 'd6', 'f3', 'O-O', 'Be3', 'e5']);

    // Four Pawns 5.f4
    walkLine(kid, ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'Bg7', 'e4', 'd6', 'f4', 'O-O', 'Nf3', 'c5', 'd5']);

    expect(kid.rootFen).toBe(normalizeFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'));
  });
});
