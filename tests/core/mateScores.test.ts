/** Mate scores, finished games and late engine output: what plain centipawn tests don't reach. */
import { describe, expect, it } from 'vitest';
import { capEvalCp, evalLossBetween } from '../../src/core/evalMath';
import { evaluateMoveWithEngine } from '../../src/core/engineEvaluator';
import { computeSharpnessAndCliff } from '../../src/core/personalBookEngine';
import {
  compareMoves,
  createFallbackUciWorker,
  parseUciInfoLine,
  StockfishUciBridge,
} from '../../src/core/stockfishDiffEngine';
import type { UciEvaluationResult, UciMessageListener, UciWorkerLike } from '../../src/core/stockfishDiffEngine';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const AFTER_E4_E5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
/** Black to move mates with 2... Qh4#. */
const FOOLS_MATE = 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq g3 0 2';

/** Engine that answers nothing by itself; tests emit its lines. */
function silentWorker() {
  const listeners = new Set<UciMessageListener>();
  const sent: string[] = [];
  const worker: UciWorkerLike = {
    postMessage: (cmd) => void sent.push(cmd),
    addEventListener: (_t, l) => void listeners.add(l),
    removeEventListener: (_t, l) => void listeners.delete(l),
  };
  return { worker, sent, emit: (line: string) => listeners.forEach((l) => l({ data: line })) };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('mate arithmetic', () => {
  it('caps mates at "decisive", keeps normal scores and never returns NaN', () => {
    expect([9_970, -9_980, 35, -120, Number.NaN, Infinity].map(capEvalCp)).toEqual([1000, -1000, 35, -120, 0, 1000]);
    expect(evalLossBetween(9_970, 9_950)).toBe(0); // mate in 3 or in 5: still mate
    expect(evalLossBetween(9_970, 1_400)).toBe(0); // gives up the mate, but stays completely won
    expect(evalLossBetween(20, -9_970)).toBe(1_020); // walks into a mate
    expect(evalLossBetween(-50, 10)).toBe(0);
  });

  it('orders mate scores: sooner is better when mating, later is better when getting mated', () => {
    const cp = (n: number) => parseUciInfoLine(`info depth 9 multipv 1 score mate ${n} pv e2e4`)!.scoreCp;
    expect(cp(1)).toBeGreaterThan(cp(3));
    expect(cp(3)).toBeGreaterThan(900);
    expect(cp(-5)).toBeGreaterThan(cp(-2));
    expect(cp(0)).toBeLessThan(cp(-1)); // already checkmated
  });

  it('a cliff into mate is big but still a centipawn number', () => {
    const onlyMove = computeSharpnessAndCliff([30, -9_980, -9_960], 0.1, AFTER_E4_E5);
    expect(onlyMove.opponentCliffCp).toBe(1_030);
    expect(onlyMove.sharpnessIndex).toBeLessThanOrEqual(100);
    // `mate 3` next to `mate 8`, or getting mated whatever you do: no cliff.
    expect(computeSharpnessAndCliff([9_970, 9_920, 9_900], 0.1, AFTER_E4_E5).opponentCliffCp).toBe(0);
    expect(computeSharpnessAndCliff([-9_940, -9_970, -9_980], 0.1, AFTER_E4_E5).opponentCliffCp).toBe(0);
  });

  it('a move that wins slower than the mate loses nothing; one that allows mate loses a lot', async () => {
    // Scores are from the side to move, i.e. the opponent's after a move.
    const evaluator = (scoreAfterD3: number) => async (fen: string): Promise<UciEvaluationResult> => {
      const root = fen.split(' ')[1] === 'w';
      const scoreCp = root ? 9_970 : fen.includes('/3P4/') ? scoreAfterD3 : -9_980;
      return { bestMoveUci: root ? 'g1f3' : 'b8c6', scoreCp, pv: [], lines: [{ multipv: 1, depth: 12, scoreCp, pv: [] }] };
    };
    expect((await evaluateMoveWithEngine(evaluator(-1_300), AFTER_E4_E5, 'd2d3'))!.evalLossCp).toBe(0);
    expect((await evaluateMoveWithEngine(evaluator(9_980), AFTER_E4_E5, 'd2d3'))!.evalLossCp).toBe(2_000);
  });
});

describe('positions where the game is over', () => {
  it('scores checkmate as lost and stalemate as a draw', async () => {
    const bridge = new StockfishUciBridge(createFallbackUciWorker());
    const mated = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
    expect((await bridge.evaluatePosition(mated)).scoreCp).toBe(-10_000);
    expect((await bridge.evaluatePosition('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1')).scoreCp).toBe(0);
  });

  it('a book move that mates is better than anything else', async () => {
    const bridge = new StockfishUciBridge(createFallbackUciWorker());
    const diff = await compareMoves(FOOLS_MATE, 'b8c6', 'd8h4', { bridge, depth: 4 });
    expect(diff.bookEvalCp).toBe(10_000); // used to be 0.00, so missing the mate looked harmless
    expect(diff.evalDeltaCp).toBeGreaterThan(5_000);
    expect(diff.bookPv).toEqual([]);
  });
});

describe('late engine output', () => {
  it('discards a stopped search that answers only after the next one has started', async () => {
    const { worker, sent, emit } = silentWorker();
    const bridge = new StockfishUciBridge(worker);
    const first = bridge.evaluatePosition(START);
    await settle();
    const second = bridge.evaluatePosition(AFTER_E4_E5);
    expect((await first).cancelled).toBe(true); // given up after 250 ms without an answer to `stop`
    await settle();
    expect(sent.filter((c) => c.startsWith('go'))).toHaveLength(2);

    // Two plies apart the same side is to move, so these moves are legal in the new position as well.
    emit('info depth 7 multipv 1 score cp 900 pv d2d4 d7d5');
    emit('bestmove d2d4');
    emit('info depth 12 multipv 1 score cp 25 pv g1f3 b8c6');
    emit('bestmove g1f3');
    const result = await second;
    expect(result).toMatchObject({ bestMoveUci: 'g1f3', scoreCp: 25, cancelled: false });
    expect(result.lines).toHaveLength(1);

    // The bridge has not lost count: the next search works as usual.
    const third = bridge.evaluatePosition(START);
    await settle();
    emit('info depth 3 multipv 1 score cp 40 pv e2e4');
    emit('bestmove e2e4');
    expect((await third).bestMoveUci).toBe('e2e4');
  });

  it('does not wait for a late answer that never comes', async () => {
    const { worker, emit } = silentWorker();
    const bridge = new StockfishUciBridge(worker);
    void bridge.evaluatePosition(START);
    await settle();
    const second = bridge.evaluatePosition(AFTER_E4_E5, { depth: 10 });
    await new Promise((r) => setTimeout(r, 300));
    emit('info depth 10 multipv 1 score cp 25 pv g1f3 b8c6');
    emit('bestmove g1f3');
    expect((await second).bestMoveUci).toBe('g1f3');
  });

  it('stopping a search that has not been sent to the engine yet settles it', async () => {
    const { worker, sent } = silentWorker();
    const bridge = new StockfishUciBridge(worker);
    const running = bridge.evaluatePosition(START);
    bridge.stop();
    expect((await running).cancelled).toBe(true); // used to hang forever
    await settle();
    expect(sent.some((c) => c.startsWith('go') || c === 'stop')).toBe(false);
  });
});
