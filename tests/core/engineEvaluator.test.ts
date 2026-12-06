import { describe, expect, it, vi } from 'vitest';
import {
  createCachedPositionEvaluator,
  createPersonalBookStockfishEvaluator,
  createStockfishCandidateEvaluator,
  evaluateMoveWithEngine,
} from '../../src/core/engineEvaluator';
import type { EngineBridgeLike } from '../../src/core/engineEvaluator';
import { rankUserNodeCandidates } from '../../src/core/lichessAutoBuilder';
import type { LichessExplorerResponse } from '../../src/core/lichessAutoBuilder';
import { normalizeFen } from '../../src/core/pgnCompiler';
import type { UciEvaluationResult } from '../../src/core/stockfishDiffEngine';
import type { VenomConfig } from '../../src/core/types';

/** 1.e4 c5, White to move. */
const SICILIAN = normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2');
/** 1.e4, Black to move. */
const AFTER_E4 = normalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');

function uciResult(scores: number[], cancelled = false, bestMoveUci = '0000'): UciEvaluationResult {
  return {
    bestMoveUci,
    scoreCp: scores[0] ?? 0,
    pv: [],
    lines: scores.map((scoreCp, i) => ({ multipv: i + 1, depth: 12, scoreCp, pv: ['a2a3'] })),
    ...(cancelled ? { cancelled: true } : {}),
  };
}

/**
 * Scripted bridge: `scores` maps a board-prefix of the FEN to side-to-move MultiPV scores.
 * Tracks call counts and concurrent searches.
 */
function scriptedBridge(
  scores: Record<string, number[]>,
  opts: { delayMs?: number; cancelled?: boolean; best?: Record<string, string> } = {},
) {
  const calls: string[] = [];
  let active = 0;
  let maxActive = 0;
  const stop = vi.fn();
  const bridge: EngineBridgeLike = {
    async evaluatePosition(fen) {
      calls.push(fen);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, opts.delayMs ?? 0));
      active -= 1;
      const board = fen.split(' ')[0]!;
      const match = Object.entries(scores).find(([prefix]) => board === prefix.split(' ')[0]);
      const best = Object.entries(opts.best ?? {}).find(([prefix]) => board === prefix.split(' ')[0]);
      return uciResult(match?.[1] ?? [0, 0, 0], opts.cancelled, best?.[1]);
    },
    stop,
  };
  return { bridge, calls, stop, maxActive: () => maxActive };
}

const AFTER_NF3 = 'rnbqkbnr/pp1ppppp/8/2p5/4P3/5N2/PPPP1PPP/RNBQKB1R';
const AFTER_QH5 = 'rnbqkbnr/pp1ppppp/8/2p4Q/4P3/8/PPPP1PPP/RNB1KBNR';
const AFTER_C5 = 'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR';

describe('engineEvaluator', () => {
  it('computes evalLossCp, White-perspective evalCp and MultiPV from side-to-move scores (White mover)', async () => {
    const { bridge } = scriptedBridge({
      [SICILIAN]: [40, 30, 20], // White to move: +0.40 for White
      [AFTER_NF3]: [-35, -20, 10], // Black to move after 2.Nf3: White is +0.35
    });
    const evaluate = createCachedPositionEvaluator({ bridge });
    const res = await evaluateMoveWithEngine(evaluate, SICILIAN, 'g1f3');
    expect(res).toMatchObject({
      moverEvalBeforeCp: 40,
      moverEvalAfterCp: 35,
      evalLossCp: 5,
      evalCp: 35,
      multiPvEvalsCp: [-35, -20, 10],
    });
  });

  it('negates correctly for a Black mover', async () => {
    const { bridge } = scriptedBridge({
      [AFTER_E4]: [-30, -40, -50], // Black to move: Black is -0.30
      [AFTER_C5]: [35, 20, 5], // White to move after 1...c5: White +0.35
    });
    const res = await evaluateMoveWithEngine(createCachedPositionEvaluator({ bridge }), AFTER_E4, 'c7c5');
    expect(res?.moverEvalAfterCp).toBe(-35);
    expect(res?.evalLossCp).toBe(5);
    expect(res?.evalCp).toBe(35);
  });

  it("measures loss against the engine's best move searched the same way (no root/child parity bias)", async () => {
    const { bridge } = scriptedBridge(
      {
        [SICILIAN]: [80, 60, 40], // root search inflated vs. its children
        [AFTER_NF3]: [-35, -20, 10], // after the best move: White +0.35
        [AFTER_QH5]: [60, 40, 30], // after 2.Qh5: White -0.60
      },
      { best: { [SICILIAN]: 'g1f3' } },
    );
    const evaluate = createCachedPositionEvaluator({ bridge });
    const best = await evaluateMoveWithEngine(evaluate, SICILIAN, 'g1f3');
    const worse = await evaluateMoveWithEngine(evaluate, SICILIAN, 'd1h5');
    expect(best?.evalLossCp).toBe(0);
    expect(worse?.evalLossCp).toBe(95);
  });

  it('PersonalBook evaluator returns real evalDropCp and side-to-move evalCp', async () => {
    const { bridge } = scriptedBridge(
      {
        [SICILIAN]: [40, 30, 20],
        [AFTER_NF3]: [-35, -20, 10],
        [AFTER_QH5]: [60, 40, 30],
      },
      { best: { [SICILIAN]: 'g1f3' } },
    );
    const evaluator = createPersonalBookStockfishEvaluator(createCachedPositionEvaluator({ bridge }));
    const qh5 = await evaluator(AFTER_QH5, 'd1h5', { fenBefore: SICILIAN });
    // Black to move after 2.Qh5 scores +0.60: White lost 0.95 vs 2.Nf3 (+0.35)
    expect(qh5).toMatchObject({ evalDropCp: 95, evalCp: 60, multiPvEvalsCp: [60, 40, 30] });
    const node = await evaluator(SICILIAN);
    expect(node).toMatchObject({ evalCp: 40, bestMoveUci: 'g1f3', multiPvEvalsCp: [40, 30, 20] });
  });

  it('serializes evaluators that share one bridge', async () => {
    const { bridge, maxActive } = scriptedBridge({}, { delayMs: 5 });
    const a = createCachedPositionEvaluator({ bridge });
    const b = createCachedPositionEvaluator({ bridge, depth: 8 });
    await Promise.all([a(SICILIAN), b(SICILIAN), a(AFTER_E4), b(AFTER_E4)]);
    expect(maxActive()).toBe(1);
  });

  it('caches positions and serializes concurrent searches on one bridge', async () => {
    const { bridge, calls, maxActive } = scriptedBridge({}, { delayMs: 5 });
    const evaluate = createCachedPositionEvaluator({ bridge });
    await Promise.all([evaluate(SICILIAN), evaluate(AFTER_E4), evaluate(SICILIAN)]);
    await evaluate(SICILIAN + ' 0 2');
    expect(calls).toHaveLength(2);
    expect(maxActive()).toBe(1);
  });

  it('does not cache cancelled searches and returns null for them', async () => {
    const { bridge, calls } = scriptedBridge({}, { cancelled: true });
    const evaluate = createCachedPositionEvaluator({ bridge });
    expect(await evaluate(SICILIAN)).toBeNull();
    expect(await evaluate(SICILIAN)).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it('rejects with AbortError and stops the running search when aborted', async () => {
    const { bridge, stop } = scriptedBridge({}, { delayMs: 20 });
    const evaluate = createCachedPositionEvaluator({ bridge });
    const ctrl = new AbortController();
    const pending = evaluate(SICILIAN, ctrl.signal);
    setTimeout(() => ctrl.abort(), 1);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(stop).toHaveBeenCalled();
    await expect(evaluate(AFTER_E4, ctrl.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('overrides partial precomputed data with the engine, but trusts complete engine data', async () => {
    const { bridge, calls } = scriptedBridge({
      [SICILIAN]: [40, 30, 20],
      [AFTER_NF3]: [-35, -20, 10],
    });
    const evaluator = createStockfishCandidateEvaluator(createCachedPositionEvaluator({ bridge }));
    // e.g. the 401 fallback's shallow MultiPV estimate: replaced by the per-move search
    const partial = await evaluator(SICILIAN, 'g1f3', { uci: 'g1f3', san: 'Nf3', white: 1, draws: 1, black: 1, evalLossCp: 49 });
    expect(partial).toEqual({ evalLossCp: 5, evalCp: 35, multiPvEvalsCp: [-35, -20, 10] });

    calls.length = 0;
    const complete = await evaluator(SICILIAN, 'g1f3', {
      uci: 'g1f3',
      san: 'Nf3',
      white: 1,
      draws: 1,
      black: 1,
      evalLossCp: 7,
      evalCp: 30,
      multiPvEvalsCp: [-30, -10, 0],
    });
    expect(complete).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('rankUserNodeCandidates rejects an unsound popular move and attaches real evals', async () => {
    const config: VenomConfig = {
      ratings: [1800],
      speeds: ['blitz'],
      style: 'venomous',
      minOpponentFreq: 0.05,
      minSurpriseFreq: 0.015,
      maxSurpriseFreq: 0.15,
      maxEvalDropCp: 35,
      maxDepthPlies: 2,
      minCandidateGames: 100,
    };
    const { bridge } = scriptedBridge({
      [SICILIAN]: [40, 30, 20],
      [AFTER_NF3]: [-35, -20, 10], // loses 5cp: sound
      [AFTER_QH5]: [60, 40, 30], // 2.Qh5?: White -0.60, loses 100cp: unsound
    });
    const evaluator = createStockfishCandidateEvaluator(createCachedPositionEvaluator({ bridge }));
    const response: LichessExplorerResponse = {
      white: 6000,
      draws: 1000,
      black: 3000,
      moves: [
        { uci: 'g1f3', san: 'Nf3', white: 3000, draws: 800, black: 2200 },
        { uci: 'd1h5', san: 'Qh5', white: 3000, draws: 200, black: 800 }, // flashy win rate, bad move
      ],
    };

    const ranked = await rankUserNodeCandidates(SICILIAN, 'w', response, config, evaluator);
    expect(ranked.map((e) => e.uci)).toEqual(['g1f3']);
    expect(ranked[0]!.evalCp).toBe(35);
    expect(response.moves[0]!.multiPvEvalsCp).toEqual([-35, -20, 10]);
  });
});
