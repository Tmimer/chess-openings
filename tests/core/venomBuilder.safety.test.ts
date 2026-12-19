/** Trunk locking under transpositions, scoring edge cases, and what happens when no data is available. */
import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import { synthesizeFallbackExplorerResponse } from '../../src/core/explorerFallback';
import {
  autoBuildRepertoireBranch,
  computeBayesianSmoothedWinRate,
  computeVenomScore,
  computeWilsonLowerBound,
  LichessExplorerQueue,
  rankCandidates,
  rankUserNodeCandidates,
  trunkPositions,
} from '../../src/core/lichessAutoBuilder';
import type { LichessExplorerMove, LichessExplorerResponse } from '../../src/core/lichessAutoBuilder';
import { compilePgnToRepertoire, normalizeFen, STANDARD_START_FEN } from '../../src/core/pgnCompiler';
import type { Repertoire, VenomConfig } from '../../src/core/types';

const CONFIG: VenomConfig = {
  ratings: [1800],
  speeds: ['blitz'],
  style: 'venomous',
  minOpponentFreq: 0.05,
  minSurpriseFreq: 0.015,
  maxSurpriseFreq: 0.15,
  maxEvalDropCp: 35,
  maxDepthPlies: 8,
  minCandidateGames: 500,
};

const at = (...moves: string[]) => {
  const board = new Chess();
  moves.forEach((m) => board.move(m));
  return normalizeFen(board.fen());
};
const popular = (uci: string, san: string, score = 0.5): LichessExplorerMove => ({
  uci, san, white: Math.round(10_000 * score), draws: 500, black: Math.round(10_000 * (1 - score)), evalLossCp: 0,
});
const explorer = (positions: Record<string, LichessExplorerMove[]>) =>
  new LichessExplorerQueue({
    cache: { get: () => undefined, set: () => undefined },
    fetchFn: (async (url: string) => {
      const fen = normalizeFen(new URL(url).searchParams.get('fen')!);
      return new Response(JSON.stringify({ white: 0, draws: 0, black: 0, moves: positions[fen] ?? [] }));
    }) as unknown as typeof fetch,
  });
const sans = (rep: Repertoire, fen: string) => rep.nodes[fen as keyof typeof rep.nodes]?.edges.map((e) => e.san);

describe('the opening trunk keeps its moves', () => {
  const scotch = () => compilePgnToRepertoire('1. e4 e5 2. Nf3 Nc6 3. d4 exd4 4. Bc4 Nf6 *', 'Scotch Gambit', 'w', { id: 's' });
  const tabiyaChoice = at('e4', 'e5', 'Nf3', 'Nc6');
  const positions = {
    [at('e4', 'Nc6')]: [popular('g1f3', 'Nf3')],
    [at('e4', 'Nc6', 'Nf3')]: [popular('e7e5', 'e5')],
    [tabiyaChoice]: [popular('f1b5', 'Bb5', 0.9), popular('d2d4', 'd4', 0.5)],
    [at('e4', 'e5', 'Nf3', 'Nc6', 'd4')]: [popular('d7d6', 'd6')],
    [at('e4', 'e5', 'Nf3', 'Nc6', 'd4', 'd6')]: [popular('f1b5', 'Bb5')],
  };

  it('when a sideline transposes into it', async () => {
    const { repertoire } = await autoBuildRepertoireBranch({
      color: 'w', repertoire: scotch(), anchorMode: 'current-board', anchorFen: at('e4', 'Nc6'), config: CONFIG, queue: explorer(positions),
    });
    expect(sans(repertoire, at('e4', 'Nc6', 'Nf3'))).toEqual(['e5']); // it got there...
    expect(sans(repertoire, tabiyaChoice)).toEqual(['d4']); // ...and 3. Bb5 was not put next to 3. d4
    expect(sans(repertoire, at('e4', 'e5', 'Nf3', 'Nc6', 'd4'))).toEqual(['exd4', 'd6']); // built behind it instead
    expect(sans(repertoire, at('e4', 'e5', 'Nf3', 'Nc6', 'd4', 'd6'))).toEqual(['Bb5']);
  });

  it('when the build starts in the middle of it', async () => {
    const { repertoire } = await autoBuildRepertoireBranch({
      color: 'w', repertoire: scotch(), anchorMode: 'current-board', anchorFen: tabiyaChoice, config: CONFIG, queue: explorer(positions),
    });
    expect(sans(repertoire, tabiyaChoice)).toEqual(['d4']);
    const d4 = repertoire.nodes[tabiyaChoice]!.edges[0]!;
    expect(d4.gameCount).toBe(10_500); // statistics are still refreshed
  });

  it('unless the user unlocked those moves', async () => {
    const rep = scotch();
    const stem = [{ ply: 1, turn: 'w' as const, uci: 'e2e4', san: 'e4', label: '1.e4', fenBefore: rep.rootFen, fenAfter: at('e4') }];
    expect(trunkPositions(rep, stem)).toEqual(new Set([rep.rootFen]));
    expect(trunkPositions(rep)).toEqual(
      new Set([rep.rootFen, at('e4', 'e5'), tabiyaChoice, at('e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4')]),
    );
    expect(trunkPositions(null).size).toBe(0);
  });
});

describe('scores', () => {
  it('are finite numbers for any input, and gated moves are always negative', () => {
    const values = [0, 0.5, Number.NaN, 2];
    const games = [undefined, 0, 499, 500];
    for (const style of ['solid', 'sharp', 'venomous'] as const) {
      for (const winRate of values) {
        for (const drawRate of values) {
          for (const moveGames of games) {
            for (const multiPvEvalsCp of [undefined, [], [9_970], [0, -9_980, -9_990], [Number.NaN, 1, 2]]) {
              const score = computeVenomScore({ winRate, drawRate, pickRate: 0.05, moveGames, multiPvEvalsCp }, { ...CONFIG, style });
              expect(Number.isFinite(score)).toBe(true);
              expect(score < 0).toBe(moveGames !== undefined && moveGames < 500);
            }
          }
        }
      }
    }
  });

  it('smoothing is exact, bounded, and grows with the sample', () => {
    expect(computeBayesianSmoothedWinRate(1, 1, 300)).toBeCloseTo((1 + 150) / 301, 12);
    expect(computeBayesianSmoothedWinRate(0, 0, 0)).toBe(0.5);
    expect(computeWilsonLowerBound(0, 0)).toBe(0);
    expect(computeWilsonLowerBound(60, 100)).toBeCloseTo(0.502, 3); // reference value for z = 1.96
    const bounds = [10, 100, 1_000, 100_000].map((n) => computeWilsonLowerBound(0.6 * n, n));
    expect([...bounds].sort((a, b) => a - b)).toEqual(bounds);
    for (const n of [1, 7, 500]) for (let w = 0; w <= n; w += 1) {
      expect(computeWilsonLowerBound(w, n)).toBeLessThanOrEqual(w / n + 1e-12);
      expect(computeWilsonLowerBound(w, n)).toBeGreaterThanOrEqual(0);
    }
  });

  it('read wins from the side of the repertoire: a mirrored position scores the same for Black', async () => {
    const afterE4 = normalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
    const forWhite: LichessExplorerResponse = { white: 0, draws: 0, black: 0, moves: [{ uci: 'e2e4', san: 'e4', white: 6_000, draws: 1_000, black: 3_000 }] };
    const forBlack: LichessExplorerResponse = { white: 0, draws: 0, black: 0, moves: [{ uci: 'e7e5', san: 'e5', white: 3_000, draws: 1_000, black: 6_000 }] };
    const [white] = await rankUserNodeCandidates(normalizeFen(STANDARD_START_FEN), 'w', forWhite, CONFIG);
    const [black] = await rankUserNodeCandidates(afterE4, 'b', forBlack, CONFIG);
    expect(white!.winRate).toBe(0.6);
    expect(black!.winRate).toBe(0.6);
    expect(black!.venomScore).toBe(white!.venomScore);
  });

  it('cope with explorer answers that leave numbers out', async () => {
    const response = { white: 0, draws: 0, black: 0, moves: [{ uci: 'e2e4', san: 'e4', black: 900 }] } as unknown as LichessExplorerResponse;
    const [e4] = await rankUserNodeCandidates(normalizeFen(STANDARD_START_FEN), 'w', response, CONFIG);
    expect(e4).toMatchObject({ winRate: 0, drawRate: 0, gameCount: 900 });
  });

  it('the sharpness weight changes what sharpness is worth, and 1 changes nothing', () => {
    const sharp = { winRate: 0.5, drawRate: 0.05, pickRate: 0.05, moveGames: 5_000, multiPvEvalsCp: [20, -130, -200] };
    const score = (sharpnessWeight: number | undefined, style: VenomConfig['style'], stats: object = sharp) =>
      computeVenomScore({ ...sharp, ...stats }, { ...CONFIG, style, sharpnessWeight });
    for (const style of ['solid', 'sharp', 'venomous'] as const) {
      expect(score(1, style)).toBe(score(undefined, style));
      expect(score(2, style)).toBeGreaterThan(score(1, style));
      expect(score(0.5, style)).toBeLessThan(score(1, style));
    }
  });

  it('keeping a won position is no evaluation loss, even if a mate was available', () => {
    const edge = (uci: string, san: string, evalCp: number) => ({
      uci, san, nextFen: at(san), nags: [], annotations: { arrows: [], circles: [] }, evalCp, gameCount: 5_000, winRate: 0.5, drawRate: 0.1,
    });
    const ranked = rankCandidates([edge('e2e4', 'e4', 9_970), edge('d2d4', 'd4', 1_500), edge('a2a3', 'a3', 20)], CONFIG);
    expect(ranked.map((e) => e.san).sort()).toEqual(['d4', 'e4']);
  });
});

describe('without Lichess', () => {
  it('suggests nothing when neither the engine nor the player\'s games have an answer', async () => {
    const response = await synthesizeFallbackExplorerResponse({ fen: STANDARD_START_FEN, evaluateMultiPv: async () => [] });
    expect(response).toEqual({ white: 0, draws: 0, black: 0, moves: [], estimated: true }); // used to make up 1. a3, 1. a4 and 1. b3
  });
});
