/**
 * Shared, cached Stockfish evaluation for background analysis (Venom Auto-Builder,
 * PersonalBook task scans).
 *
 * - Runs on its own {@link StockfishUciBridge} (a dedicated Web Worker in the browser) so it
 *   never preempts the Drill Arena's live MultiPV panel or the move-diff drawer, which share
 *   the default bridge.
 * - Requests are serialized: the bridge cancels an in-flight search when a new one arrives,
 *   so concurrent callers would otherwise cancel each other.
 * - Results are cached per normalized FEN + depth + MultiPV; cancelled searches are not cached.
 * - Honors `AbortSignal`: an abort stops the running search and rejects with `AbortError`.
 *
 * Score conventions: UCI scores are from the side to move. Every helper here documents which
 * perspective it returns.
 */
import { Chess } from 'chess.js';
import type { CandidateEngineEval, CandidateMoveEvaluator, LichessExplorerMove } from './lichessAutoBuilder';
import { evalLossBetween } from './evalMath';
import type { CandidateStockfishAnalysis } from './personalBookEngine';
import { normalizeFen } from './pgnCompiler';
import { StockfishUciBridge } from './stockfishDiffEngine';
import type { EvaluatePositionOptions, UciEvaluationResult } from './stockfishDiffEngine';

export const DEFAULT_ANALYSIS_DEPTH = 12;
export const DEFAULT_ANALYSIS_MULTIPV = 3;
const MATE_SCORE_CP = 10_000;

/** Minimal bridge surface used by the evaluator (real bridge, mock, or test double). */
export interface EngineBridgeLike {
  evaluatePosition(fen: string, options?: EvaluatePositionOptions): Promise<UciEvaluationResult>;
  stop?(): void;
}

/**
 * Evaluate a position. Resolves to the raw UCI result (scores from the side to move),
 * or `null` if the search was cancelled by another bridge user. Rejects with `AbortError`
 * when `signal` aborts.
 */
export type PositionEvaluator = (fen: string, signal?: AbortSignal) => Promise<UciEvaluationResult | null>;

export interface CachedPositionEvaluatorOptions {
  /** Bridge or lazy bridge factory (defaults to the shared analysis bridge). */
  bridge?: EngineBridgeLike | (() => EngineBridgeLike);
  depth?: number;
  multiPv?: number;
  /** Maximum cached positions before the oldest entries are evicted (default 2000). */
  maxCacheEntries?: number;
}

let analysisBridge: StockfishUciBridge | null = null;

/** Dedicated Stockfish bridge for background analysis (separate worker from the Drill Arena). */
export function getAnalysisStockfishBridge(): StockfishUciBridge {
  if (!analysisBridge) {
    analysisBridge = new StockfishUciBridge(undefined, DEFAULT_ANALYSIS_MULTIPV);
  }
  return analysisBridge;
}

/** One promise chain per bridge, so evaluators sharing a worker never preempt each other. */
const bridgeChains = new WeakMap<EngineBridgeLike, Promise<unknown>>();

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

/** Create a serialized, cached {@link PositionEvaluator}. */
export function createCachedPositionEvaluator(
  options: CachedPositionEvaluatorOptions = {},
): PositionEvaluator {
  const depth = options.depth ?? DEFAULT_ANALYSIS_DEPTH;
  const multiPv = options.multiPv ?? DEFAULT_ANALYSIS_MULTIPV;
  const maxEntries = options.maxCacheEntries ?? 2000;
  const resolveBridge = (): EngineBridgeLike => {
    const b = options.bridge;
    if (!b) return getAnalysisStockfishBridge();
    return typeof b === 'function' ? b() : b;
  };

  const cache = new Map<string, UciEvaluationResult>();

  return (fen, signal) => {
    const key = `${normalizeFen(fen)}|d${depth}|pv${multiPv}`;
    const cached = cache.get(key);
    if (cached) return Promise.resolve(cached);
    if (signal?.aborted) return Promise.reject(abortError(signal));

    const bridge = resolveBridge();
    const chain = bridgeChains.get(bridge) ?? Promise.resolve();
    const run = chain.then(async () => {
      const again = cache.get(key);
      if (again) return again;
      if (signal?.aborted) throw abortError(signal);

      const onAbort = () => bridge.stop?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const result = await bridge.evaluatePosition(fen, { depth, multiPv, signal });
        if (signal?.aborted) throw abortError(signal);
        if (result.cancelled) return null;
        cache.set(key, result);
        if (cache.size > maxEntries) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        return result;
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    });
    bridgeChains.set(
      bridge,
      run.catch(() => undefined),
    );
    return run;
  };
}

let sharedEvaluator: PositionEvaluator | null = null;

/** App-wide cached evaluator on the analysis bridge (shared by the Auto-Builder and PersonalBook scans). */
export function getSharedPositionEvaluator(): PositionEvaluator {
  if (!sharedEvaluator) sharedEvaluator = createCachedPositionEvaluator();
  return sharedEvaluator;
}

interface MoverScoreAfter {
  /** Score for the mover after the move (negated opponent-to-move score). */
  moverCp: number;
  /** Raw MultiPV scores after the move (opponent to move), best first. */
  multiPvEvalsCp: number[];
}

function parseUci(uci: string): { from: string; to: string; promotion?: string } {
  const promotion = uci.slice(4, 5);
  return promotion
    ? { from: uci.slice(0, 2), to: uci.slice(2, 4), promotion }
    : { from: uci.slice(0, 2), to: uci.slice(2, 4) };
}

/** Score the position after `uci` for the mover. `undefined` = illegal move, `null` = cancelled. */
async function scoreAfterMove(
  evaluate: PositionEvaluator,
  fenBefore: string,
  uci: string,
  signal?: AbortSignal,
): Promise<MoverScoreAfter | null | undefined> {
  const board = new Chess(normalizeFen(fenBefore) + ' 0 1');
  try {
    board.move(parseUci(uci));
  } catch {
    return undefined;
  }
  if (board.isCheckmate()) return { moverCp: MATE_SCORE_CP, multiPvEvalsCp: [] };
  if (board.isDraw() || board.isStalemate()) return { moverCp: 0, multiPvEvalsCp: [] };
  const after = await evaluate(board.fen(), signal);
  if (!after) return null;
  return {
    moverCp: -after.scoreCp,
    multiPvEvalsCp: [...after.lines].sort((a, b) => a.multipv - b.multipv).map((l) => l.scoreCp),
  };
}

/**
 * Engine view of one move from `fenBefore`:
 * - `moverEvalBeforeCp`: mover's score after the engine's own best move in `fenBefore`.
 * - `moverEvalAfterCp`: mover's score after `uci`.
 * - `evalLossCp`: `max(0, before - after)`, with both capped at "decisive" (a slower win loses nothing).
 * - `evalCp`: score after the move, White's perspective.
 * - `multiPvEvalsCp`: raw MultiPV scores after the move (opponent to move), best first.
 *
 * The loss compares two child positions searched the same way (opponent to move, same depth)
 * rather than the root search vs. a child search, whose depth parity alone skews results by
 * tens of centipawns. The engine's best move therefore always loses exactly 0.
 * Returns `null` for illegal moves or cancelled searches.
 */
export async function evaluateMoveWithEngine(
  evaluate: PositionEvaluator,
  fenBefore: string,
  uci: string,
  signal?: AbortSignal,
): Promise<(Required<CandidateEngineEval> & { moverEvalBeforeCp: number; moverEvalAfterCp: number }) | null> {
  const mover = new Chess(normalizeFen(fenBefore) + ' 0 1').turn();

  const candidate = await scoreAfterMove(evaluate, fenBefore, uci, signal);
  if (!candidate) return null;

  const root = await evaluate(fenBefore, signal);
  if (!root) return null;
  let moverEvalBeforeCp = root.scoreCp;
  const bestUci = root.bestMoveUci;
  if (bestUci && /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(bestUci)) {
    const best = bestUci === uci ? candidate : await scoreAfterMove(evaluate, fenBefore, bestUci, signal);
    if (best === null) return null;
    if (best) moverEvalBeforeCp = Math.max(best.moverCp, candidate.moverCp);
  }

  const moverEvalAfterCp = candidate.moverCp;
  return {
    moverEvalBeforeCp,
    moverEvalAfterCp,
    evalLossCp: evalLossBetween(moverEvalBeforeCp, moverEvalAfterCp),
    evalCp: mover === 'w' ? moverEvalAfterCp : -moverEvalAfterCp,
    multiPvEvalsCp: candidate.multiPvEvalsCp,
  };
}

/**
 * Build the Stockfish evaluator used by `scanPersonalBookForVenomTasks`:
 * - Candidate moves (`moveUci` + `context.fenBefore`): real `evalDropCp` vs. the engine's best
 *   move, `evalCp` from the side to move after the move (opponent), and MultiPV 3.
 * - Positions (no move): side-to-move `evalCp`, MultiPV 3 and the engine's best move.
 */
export function createPersonalBookStockfishEvaluator(
  evaluate: PositionEvaluator = getSharedPositionEvaluator(),
): (
  fen: string,
  moveUci?: string,
  context?: { fenBefore?: string; signal?: AbortSignal },
) => Promise<CandidateStockfishAnalysis> {
  return async (fen, moveUci, context) => {
    if (moveUci && context?.fenBefore) {
      const res = await evaluateMoveWithEngine(evaluate, context.fenBefore, moveUci, context.signal);
      if (res) {
        return {
          multiPvEvalsCp: res.multiPvEvalsCp.length > 0 ? res.multiPvEvalsCp : [-res.moverEvalAfterCp],
          evalDropCp: res.evalLossCp,
          evalCp: -res.moverEvalAfterCp,
        };
      }
    }
    const result = await evaluate(fen, context?.signal);
    if (!result) return { multiPvEvalsCp: [0, 0, 0] };
    const lines = [...result.lines].sort((a, b) => a.multipv - b.multipv).map((l) => l.scoreCp);
    return {
      multiPvEvalsCp: lines.length > 0 ? lines : [result.scoreCp],
      evalCp: result.scoreCp,
      bestMoveUci: result.bestMoveUci,
    };
  };
}

/**
 * Build a {@link CandidateMoveEvaluator} for the Venom Auto-Builder from a position evaluator.
 *
 * Moves that already carry complete engine data (`evalLossCp`, `evalCp` and `multiPvEvalsCp`,
 * e.g. fixtures) are trusted as-is. Otherwise the per-move search here wins: partial estimates
 * such as the 401 fallback's shallow MultiPV `evalLossCp` are noisy and would gate sound moves.
 * If the engine is unavailable (cancelled search), existing explorer data is used unchanged.
 */
export function createStockfishCandidateEvaluator(
  evaluate: PositionEvaluator = createCachedPositionEvaluator(),
): CandidateMoveEvaluator {
  return async (fenBefore: string, uci: string, move: LichessExplorerMove, context) => {
    const hasMultiPv = (move.multiPvEvalsCp?.length ?? 0) > 0;
    if (move.evalLossCp !== undefined && move.evalCp !== undefined && hasMultiPv) return undefined;
    const res = await evaluateMoveWithEngine(evaluate, fenBefore, uci, context?.signal);
    if (!res) return undefined;
    const out: CandidateEngineEval = { evalLossCp: res.evalLossCp, evalCp: res.evalCp };
    if (res.multiPvEvalsCp.length > 0) out.multiPvEvalsCp = res.multiPvEvalsCp;
    return out;
  };
}
