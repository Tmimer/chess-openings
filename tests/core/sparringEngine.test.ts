import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import { STANDARD_START_FEN } from '../../src/core/pgnCompiler';
import { createBotEngine, createSimpleBotEngine, EngineUnavailableError } from '../../src/core/sparringEngine';
import { StockfishUciBridge, type UciMessageListener, type UciWorkerLike } from '../../src/core/stockfishDiffEngine';

/** A UCI engine that answers every `go` with `answer`, or never if that is `null`. */
function fakeWorker(answer: string | null) {
  const listeners = new Set<UciMessageListener>();
  const commands: string[] = [];
  const emit = (line: string) => listeners.forEach((l) => l({ data: line }));
  const worker: UciWorkerLike = {
    postMessage(command) {
      commands.push(command);
      if (command === 'isready') emit('readyok');
      if (command === 'stop') emit('bestmove 0000');
      if (command.startsWith('go') && answer) {
        emit(`info depth 10 multipv 1 score cp 5 pv ${answer}`);
        emit(`bestmove ${answer}`);
      }
    },
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
    terminate: () => void commands.push('terminated'),
  };
  return { worker, commands };
}

const signal = () => new AbortController().signal;

describe('limited strength on the bridge', () => {
  it('is set for the search that asks for it and lifted for the next one', async () => {
    const { worker, commands } = fakeWorker('e2e4');
    const bridge = new StockfishUciBridge(worker, 1);
    await bridge.evaluatePosition(STANDARD_START_FEN, { depth: 5, limitElo: 1650 });
    await bridge.evaluatePosition(STANDARD_START_FEN, { depth: 5, limitElo: 1650 });
    await bridge.evaluatePosition(STANDARD_START_FEN, { depth: 5 });
    expect(commands.filter((c) => c.includes('UCI_'))).toEqual([
      'setoption name UCI_LimitStrength value true',
      'setoption name UCI_Elo value 1650',
      'setoption name UCI_LimitStrength value false',
    ]);
  });

  it('stays within what Stockfish accepts', async () => {
    const { worker, commands } = fakeWorker('e2e4');
    const bridge = new StockfishUciBridge(worker, 1);
    await bridge.evaluatePosition(STANDARD_START_FEN, { limitElo: 400 });
    await bridge.evaluatePosition(STANDARD_START_FEN, { limitElo: 9000 });
    expect(commands.filter((c) => c.includes('UCI_Elo'))).toEqual([
      'setoption name UCI_Elo value 1320',
      'setoption name UCI_Elo value 3190',
    ]);
  });
});

describe('bot engine', () => {
  it('gives the move of the engine', async () => {
    const { worker, commands } = fakeWorker('d2d4');
    const engine = createBotEngine({ createBridge: () => new StockfishUciBridge(worker, 1) });
    expect(await engine.bestMove(STANDARD_START_FEN, 1320, signal())).toBe('d2d4');
    engine.dispose();
    expect(commands.at(-1)).toBe('terminated');
  });

  it('gives up on a silent engine, and tries a new one the next time', async () => {
    const workers = [fakeWorker(null), fakeWorker('e2e4')];
    let started = 0;
    const engine = createBotEngine({
      createBridge: () => new StockfishUciBridge(workers[started++]!.worker, 1),
      timeoutMs: 20,
    });
    await expect(engine.bestMove(STANDARD_START_FEN, 1320, signal())).rejects.toBeInstanceOf(EngineUnavailableError);
    expect(workers[0]!.commands.at(-1)).toBe('terminated');
    expect(await engine.bestMove(STANDARD_START_FEN, 1320, signal())).toBe('e2e4');
  });

  it('does not pass off the built-in stand-in as Stockfish', async () => {
    // Under Vitest the default bridge has no Stockfish and falls back to the stand-in.
    const engine = createBotEngine();
    await expect(engine.bestMove(STANDARD_START_FEN, 1320, signal())).rejects.toBeInstanceOf(EngineUnavailableError);
    const uci = await createSimpleBotEngine().bestMove(STANDARD_START_FEN, 1320, signal());
    expect(new Chess().move(uci).lan).toBe(uci);
  });

  it('stops when aborted, and is not broken by it', async () => {
    const { worker, commands } = fakeWorker(null);
    const engine = createBotEngine({ createBridge: () => new StockfishUciBridge(worker, 1), timeoutMs: 1000 });
    const controller = new AbortController();
    const move = engine.bestMove(STANDARD_START_FEN, 1320, controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(move).rejects.toMatchObject({ name: 'AbortError' });
    expect(commands).not.toContain('terminated');
  });
});
