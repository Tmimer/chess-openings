/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { HIGHLIGHT_LABEL } from '../../src/components/board/shapes';
import {
  StockfishUciBridge,
  analyzePositionMultiPv,
  compareMoves,
  createFallbackUciWorker,
  diffMoves,
} from '../../src/core/stockfishDiffEngine';
import type { UciMessageListener, UciWorkerLike } from '../../src/core/stockfishDiffEngine';
import { selectStockfishEngineConfig } from '../../src/workers/stockfish.worker';

/** Helper to create a controllable mocked UCI worker for deterministic unit tests. */
function createMockUciWorker(
  onGo: (positionCmd: string, goCmd: string, emit: (line: string) => void) => void,
  options: { autoEmitBestMoveOnStop?: boolean } = {},
) {
  const listeners = new Set<UciMessageListener>();
  const receivedCommands: string[] = [];
  let lastPositionCmd = '';

  const emit = (line: string) => {
    for (const listener of [...listeners]) {
      listener({ data: line });
    }
  };

  const worker: UciWorkerLike = {
    postMessage(command: string) {
      const cmd = command.trim();
      receivedCommands.push(cmd);
      if (cmd === 'uci') {
        emit('id name MockStockfish');
        emit('uciok');
      } else if (cmd === 'isready') {
        emit('readyok');
      } else if (cmd.startsWith('position ')) {
        lastPositionCmd = cmd;
      } else if (cmd.startsWith('go')) {
        onGo(lastPositionCmd, cmd, emit);
      } else if (cmd === 'stop' && (options.autoEmitBestMoveOnStop ?? true)) {
        emit('bestmove 0000');
      }
    },
    addEventListener(_type: 'message', listener: UciMessageListener) {
      listeners.add(listener);
    },
    removeEventListener(_type: 'message', listener: UciMessageListener) {
      listeners.delete(listener);
    },
  };

  return { worker, receivedCommands, emit };
}

describe('StockfishUciBridge — MultiPV 3, cancellation (stop), and WASM fallback', () => {
  it('configures MultiPV 3 and parses all 3 principal variations', async () => {
    const { worker, receivedCommands } = createMockUciWorker((_pos, _go, emit) => {
      emit('info depth 12 multipv 1 score cp 35 pv g1f3 b8c6 f1c4 g8f6');
      emit('info depth 12 multipv 2 score cp 20 pv f1c4 g8f6 d2d3 f8c5');
      emit('info depth 12 multipv 3 score cp 10 pv b1c3 g8f6 g1f3 b8c6');
      emit('bestmove g1f3');
    });

    const bridge = new StockfishUciBridge(worker, 3);
    const res = await bridge.evaluatePosition(
      'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
      { depth: 12 },
    );

    expect(receivedCommands).toContain('setoption name MultiPV value 3');
    expect(res.bestMoveUci).toBe('g1f3');
    expect(res.scoreCp).toBe(35);
    expect(res.pv).toEqual(['g1f3', 'b8c6', 'f1c4', 'g8f6']);
    expect(res.lines).toHaveLength(3);
    expect(res.lines.map((l) => l.multipv)).toEqual([1, 2, 3]);
  });

  it('ignores a duplicated bestmove from the previous search (Stockfish WASM quirk)', async () => {
    let search = 0;
    const { worker, emit } = createMockUciWorker((_pos, _go, emitLine) => {
      search += 1;
      if (search === 1) {
        emitLine('info depth 12 multipv 1 score cp 30 pv d7d5 c2c4');
        emitLine('bestmove d7d5 ponder c2c4');
      } else {
        // The engine's real output for search 2 arrives a moment later.
        setTimeout(() => {
          emitLine('info depth 12 multipv 1 score cp 0 pv d7d5 d2d4');
          emitLine('info depth 12 multipv 2 score cp -10 pv g8f6 c2c4');
          emitLine('bestmove d7d5 ponder d2d4');
        }, 5);
      }
    });

    const bridge = new StockfishUciBridge(worker, 3);
    await bridge.evaluatePosition('rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1', { depth: 12 });
    const second = bridge.evaluatePosition('rnbqkbnr/pppppppp/8/8/8/5N2/PPPPPPPP/RNBQKB1R b KQkq - 1 1', { depth: 12 });
    // A stray duplicate of search 1's bestmove lands after search 2's `go`.
    await Promise.resolve();
    emit('bestmove d7d5 ponder c2c4');

    const res = await second;
    expect(res.lines).toHaveLength(2);
    expect(res.pv).toEqual(['d7d5', 'd2d4']);
  });

  it('resolves positions with no legal moves via the fallback engine', async () => {
    const bridge = new StockfishUciBridge(createFallbackUciWorker(), 3);
    // Fool's mate: White is checkmated.
    const res = await bridge.evaluatePosition('rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3', {
      depth: 4,
    });
    expect(res.bestMoveUci).toBe('0000');
    expect(res.lines).toHaveLength(0);
  });

  it('sends "stop" to cancel an in-flight search when a new request arrives', async () => {
    let callCount = 0;
    const { worker, receivedCommands } = createMockUciWorker((_pos, _go, emit) => {
      callCount += 1;
      if (callCount === 1) {
        // First request stays in-flight until `stop` arrives
        emit('info depth 6 multipv 1 score cp 15 pv e2e4 e7e5');
        return;
      }
      // Second request completes normally
      emit('info depth 10 multipv 1 score cp 42 pv d2d4 d7d5 c2c4 e7e6');
      emit('bestmove d2d4');
    });

    const bridge = new StockfishUciBridge(worker, 3);

    const firstPromise = bridge.evaluatePosition(
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      { depth: 12 },
    );
    // Allow handshake microtask to dispatch first `go`
    await Promise.resolve();

    const secondPromise = bridge.evaluatePosition(
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      { depth: 10 },
    );

    const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);

    expect(receivedCommands).toContain('stop');
    expect(firstResult.cancelled).toBe(true);
    expect(secondResult.cancelled).toBe(false);
    expect(secondResult.bestMoveUci).toBe('d2d4');
    expect(secondResult.scoreCp).toBe(42);
  });

  describe('rapid navigation', () => {
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    const AFTER_E5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
    const searches = (commands: string[]) => commands.filter((c) => c.startsWith('position'));
    const settle = () => new Promise((r) => setTimeout(r, 0));

    /** Engine that searches until `stop`, and then answers (a moment later, like a real worker). */
    const slowWorker = () => {
      const mock = createMockUciWorker(() => {}, { autoEmitBestMoveOnStop: false });
      const post = mock.worker.postMessage.bind(mock.worker);
      mock.worker.postMessage = (cmd) => {
        post(cmd);
        if (cmd === 'stop') setTimeout(() => mock.emit('bestmove e2e4'), 1);
      };
      return mock;
    };

    it('settles every superseded request and searches only the first and the newest position', async () => {
      const { worker, receivedCommands, emit } = slowWorker();
      const bridge = new StockfishUciBridge(worker);
      const first = bridge.evaluatePosition(START);
      await settle();
      const second = bridge.evaluatePosition(AFTER_E4);
      const third = bridge.evaluatePosition(AFTER_E5);
      expect((await second).cancelled).toBe(true); // used to hang forever
      expect((await first).cancelled).toBe(true);
      await settle();
      emit('info depth 12 multipv 1 score cp 20 pv g1f3 b8c6');
      emit('bestmove g1f3');
      expect(await third).toMatchObject({ bestMoveUci: 'g1f3', cancelled: false });
      expect(searches(receivedCommands)).toEqual([`position fen ${START}`, `position fen ${AFTER_E5}`]);
    });

    it('drops late output of the previous position', async () => {
      const { worker, emit } = createMockUciWorker(() => {});
      const bridge = new StockfishUciBridge(worker);
      const first = bridge.evaluatePosition(START);
      await settle();
      const second = bridge.evaluatePosition(AFTER_E4);
      await first;
      emit('info depth 20 multipv 1 score cp 999 pv e2e4 e7e5');
      emit('info depth 20 multipv 2 score cp 998 pv d2d4 d7d5');
      emit('bestmove e2e4');
      emit('info depth 3 multipv 1 score cp -30 pv e7e5 g1f3');
      emit('bestmove e2e4');
      emit('bestmove e7e5');
      expect(await second).toMatchObject({ bestMoveUci: 'e7e5', scoreCp: -30, pv: ['e7e5', 'g1f3'], cancelled: false });
      expect((await second).lines).toHaveLength(1);
    });

    it('aborting stops a running search, rejects at once and leaves the bridge usable', async () => {
      const { worker, receivedCommands, emit } = slowWorker();
      const bridge = new StockfishUciBridge(worker);
      const controller = new AbortController();
      const running = bridge.evaluatePosition(START, { signal: controller.signal });
      await settle();
      controller.abort();
      await expect(running).rejects.toMatchObject({ name: 'AbortError' });
      expect(receivedCommands.at(-1)).toBe('stop');

      const next = bridge.evaluatePosition(AFTER_E4);
      await new Promise((r) => setTimeout(r, 5));
      emit('info depth 5 multipv 1 score cp 1 pv e7e5');
      emit('bestmove e7e5');
      expect((await next).bestMoveUci).toBe('e7e5');
    });

    it('aborting a waiting request only removes that request', async () => {
      const { worker, receivedCommands } = slowWorker();
      const bridge = new StockfishUciBridge(worker);
      const first = bridge.evaluatePosition(START);
      await settle();
      const controller = new AbortController();
      const waiting = bridge.evaluatePosition(AFTER_E4, { signal: controller.signal });
      controller.abort();
      await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
      await first;
      await settle();
      expect(searches(receivedCommands)).toHaveLength(1);
      await expect(bridge.evaluatePosition(START, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('a superseded comparison rejects and starts no second search', async () => {
      const { worker, receivedCommands } = slowWorker();
      const bridge = new StockfishUciBridge(worker);
      const comparison = compareMoves(START, 'a2a3', 'e2e4', { bridge });
      await settle();
      const newer = bridge.evaluatePosition(AFTER_E5);
      await expect(comparison).rejects.toMatchObject({ name: 'AbortError' });
      await settle();
      expect(searches(receivedCommands)).toHaveLength(2);
      bridge.terminate();
      expect((await newer).cancelled).toBe(true);
    });
  });

  it('goes back to its own MultiPV after a search with a different one', async () => {
    const { worker, receivedCommands } = createMockUciWorker((_pos, _go, emit) => {
      emit('info depth 1 multipv 1 score cp 0 pv e2e4');
      emit('bestmove e2e4');
    });
    const bridge = new StockfishUciBridge(worker, 3);
    const fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    await bridge.evaluatePosition(fen, { multiPv: 1 });
    await bridge.evaluatePosition(fen);
    await bridge.evaluatePosition(fen);
    expect(receivedCommands.filter((c) => c.includes('MultiPV'))).toEqual([
      'setoption name MultiPV value 3',
      'setoption name MultiPV value 1',
      'setoption name MultiPV value 3',
    ]);
  });

  it('keeps an exact score over a later bound', async () => {
    const { worker } = createMockUciWorker((_pos, _go, emit) => {
      emit('info depth 10 multipv 1 score cp 25 pv e2e4');
      emit('info depth 11 multipv 1 score cp 90 lowerbound pv e2e4');
      emit('bestmove e2e4');
    });
    const res = await new StockfishUciBridge(worker).evaluatePosition('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
    expect(res.scoreCp).toBe(25);
  });

  it('rejects instead of hanging when the engine script cannot be loaded', async () => {
    const { worker } = createMockUciWorker(() => {});
    const bridge = new StockfishUciBridge(worker);
    const fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const running = bridge.evaluatePosition(fen);
    worker.onerror!({ message: '404' } as ErrorEvent);
    await expect(running).rejects.toThrow('The chess engine could not be loaded: 404');
    await expect(bridge.evaluatePosition(fen)).rejects.toThrow('could not be loaded');
  });

  it('falls back cleanly when WASM binary is not loaded in unit test environments', async () => {
    const fallbackWorker = createFallbackUciWorker();
    const bridge = new StockfishUciBridge(fallbackWorker, 3);

    const res = await bridge.evaluatePosition(
      'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
      { depth: 4 },
    );

    expect(res.bestMoveUci).toMatch(/^[a-h][1-8][a-h][1-8]/);
    expect(res.pv.length).toBeGreaterThanOrEqual(1);
    expect(res.lines).toHaveLength(3);
    bridge.terminate();
  });

  it('selects multi-threaded NNUE on desktop when cross-origin isolated, and single-threaded on mobile or non-isolated hosts', () => {
    const desktop = selectStockfishEngineConfig(
      {
        wasmSupported: true,
        crossOriginIsolated: true,
        hasSharedArrayBuffer: true,
        hardwareConcurrency: 8,
        isMobile: false,
      },
      '/venomrep/stockfish',
    );
    expect(desktop.flavor).toBe('lite-multi');
    expect(desktop.scriptUrl).toBe('/venomrep/stockfish/stockfish-19-lite.js');
    expect(desktop.threads).toBe(4);

    const mobile = selectStockfishEngineConfig({
      wasmSupported: true,
      crossOriginIsolated: true,
      hasSharedArrayBuffer: true,
      hardwareConcurrency: 8,
      isMobile: true,
    });
    expect(mobile.flavor).toBe('lite-single');
    expect(mobile.scriptUrl).toMatch(/\/stockfish-19-lite-single\.js$/);
    expect(mobile.threads).toBe(1);

    const githubPages = selectStockfishEngineConfig({
      wasmSupported: true,
      crossOriginIsolated: false,
      hasSharedArrayBuffer: false,
      hardwareConcurrency: 8,
      isMobile: false,
    });
    expect(githubPages.flavor).toBe('lite-single');
    expect(githubPages.threads).toBe(1);
  });

  it('sends setoption name Threads when initialized with threads > 1', async () => {
    const { worker, receivedCommands } = createMockUciWorker((_pos, _go, emit) => {
      emit('info depth 6 multipv 1 score cp 20 pv e2e4');
      emit('bestmove e2e4');
    });
    const bridge = new StockfishUciBridge(worker, 3, 4);
    await bridge.evaluatePosition('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', {
      depth: 6,
    });
    expect(receivedCommands).toContain('setoption name Threads value 4');
    expect(receivedCommands).toContain('setoption name MultiPV value 3');
  });

  it('executes genuine Stockfish 19 Lite NNUE WASM from public/stockfish/ with MultiPV 3', async () => {
    const scriptPath = resolve(process.cwd(), 'public/stockfish/stockfish-19-lite-single.js');
    const source = readFileSync(scriptPath, 'utf8');
    const cjsRequire = createRequire(scriptPath);
    const mod: {
      exports: () => {
        processCommand(cmd: string): void;
        listener?: (line: string) => void;
        terminate?: () => void;
      };
    } = { exports: () => { throw new Error('uninitialized'); } };

    vm.runInThisContext(
      `(function(exports, require, module, __filename, __dirname){${source}\n})`,
      { filename: scriptPath },
    )(mod.exports, cjsRequire, mod, scriptPath, dirname(scriptPath));

    const sf = mod.exports();
    const listeners = new Set<UciMessageListener>();
    const idLines: string[] = [];
    sf.listener = (line: string) => {
      if (line.startsWith('id name ') || line.startsWith('No such option')) idLines.push(line);
      for (const l of [...listeners]) {
        l({ data: line });
      }
    };

    const realWasmWorker: UciWorkerLike = {
      postMessage(cmd) {
        sf.processCommand(cmd);
      },
      addEventListener(_type, listener) {
        listeners.add(listener);
      },
      removeEventListener(_type, listener) {
        listeners.delete(listener);
      },
      terminate() {
        try {
          sf.processCommand('quit');
        } catch {
          // Ignore quit teardown
        }
        sf.terminate?.();
      },
    };

    const bridge = new StockfishUciBridge(realWasmWorker, 3);
    const res = await bridge.evaluatePosition(
      'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq c6 0 2',
      { depth: 6 },
    );

    expect(idLines.some((l) => l.includes('Stockfish 19'))).toBe(true);
    expect(res.bestMoveUci).toMatch(/^[a-h][1-8][a-h][1-8]/);
    expect(res.lines).toHaveLength(3);
    expect(res.lines.map((l) => l.multipv)).toEqual([1, 2, 3]);
    expect(res.pv.length).toBeGreaterThanOrEqual(2);

    const limited = await bridge.evaluatePosition('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq c6 0 2', {
      depth: 6,
      multiPv: 1,
      limitElo: 1320,
    });
    expect(limited.bestMoveUci).toMatch(/^[a-h][1-8][a-h][1-8]/);
    expect(idLines.some((l) => l.includes('No such option'))).toBe(false);
    bridge.terminate();
  });
});

describe('compareMoves — refutation extraction and 4-ply visual board diffing', () => {
  it('extracts refutationMoveUci & refutationSan and computes 4-ply squareDiffs & summaryDiffs', async () => {
    // Position after 1.e4 e5 2.Nf3 Nc6 3.d4 exd4 (White to move):
    // FEN: r1bqkbnr/pppp1ppp/2n5/8/3pP3/5N2/PPP2PPP/RNBQKB1R w KQkq - 0 4
    //
    //Suppose White makes a terrible mistake: 4.Ke2?? (e1e2) losing castling rights and leaving e4 hanging,
    // vs Book move: 4.Nxd4 (f3d4) followed by 4...Nf6 5.Nc3 Bb4 6.Nxc6 bxc6.
    //
    // After 4.Ke2?? (e1e2):
    //   PV[0] (4 plies):
    //     1) 4...Nf6 (g8f6) — immediate refutation
    //     2) 5.Nbd2 (b1d2)
    //     3) 5...Nxe4 (f6e4) — captures White's e4 pawn! (material delta: -1p)
    //     4) 6.Nxe4 (d2e4) -> wait: let's keep Black's pawn on d4 as an outpost on d4,
    //        and have Black capture White's pawn on e4 without losing a piece:
    //        Let's trace:
    //        Position: r1bqkbnr/pppp1ppp/2n5/8/3pP3/5N2/PPP2PPP/RNBQKB1R w KQkq - 0 4
    //        User move: e1e2 (4.Ke2?? — loses castling rights!)
    //        User PV (4 plies):
    //          4...Nf6 (g8f6) [refutationMoveUci = 'g8f6', refutationSan = 'Nf6']
    //          5.a3 (a2a3)
    //          5...Nxe4 (f6e4) [captures White's e4 pawn -> White is down 1 pawn, Black has pawn on d4 & knight on e4!]
    //          6.Ke1 (e2e1)
    //        Book move: f3d4 (4.Nxd4 — recaptures d4 pawn!)
    //        Book PV (4 plies):
    //          4...Nf6 (g8f6)
    //          5.Nc3 (b1c3)
    //          5...Bb4 (f8b4)
    //          6.Be3 (c1e3)
    //        Note: after Book line, d4 has White's Knight (not Black's pawn), material is equal (0),
    //        and White retains castling rights `KQkq`!
    //        After User line, White lost castling rights (`Ke2`), Black has a pawn outpost on `d4`
    //        (and knight outpost on `e4`), White's `e4` pawn was captured (`material-lost`), and
    //        White is down 2 pawns relative to book (didn't recapture d4 AND lost e4) — or if White
    //        captured d4 earlier, let's check a position where material delta is exactly -1p!

    // Let's use the exact Italian / Open Game position after 1.e4 e5 2.Nf3 Nc6 3.Bc4 Nf6 (White to move):
    // FEN: r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4
    //
    // User mistake: 4.Ke2?? (e1e2) — loses castling rights and hangs e4!
    //   User PV (4 plies):
    //     4...Nxe4 (f6e4) -> immediate refutation capturing the e4 pawn (`refutationSan = 'Nxe4'`)
    //     5.d3 (d2d3)
    //     5...Nd4+ (c6d4) -> Black knight lands on outpost `d4`!
    //     6.Ke1 (e2e1)
    //   End state of User branch:
    //     - White lost 1 pawn (`e4`), so Material delta vs Book is `-1p`!
    //     - White lost castling rights (`4.Ke2`)!
    //     - Black has a Knight outpost on `d4` (`c6d4`) and `e4` (`f6e4`)!
    //
    // Book move: 4.d3 (d2d3) — solid book move protecting e4 and keeping castling rights!
    //   Book PV (4 plies):
    //     4...Bc5 (f8c5)
    //     5.O-O (e1g1)
    //     5...d6 (d7d6)
    //     6.Nc3 (b1c3)
    const startFen = 'r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4';

    const { worker } = createMockUciWorker((posCmd, _goCmd, emit) => {
      if (posCmd.includes('RNBQ1K1R') || posCmd.includes('K2R b')) {
        // Position after book move 4.d3 (castling rights KQkq still intact in FEN):
        emit('info depth 12 multipv 1 score cp -25 pv f8c5 e1g1 d7d6 b1c3');
        emit('bestmove f8c5');
      } else {
        // Position after user mistake 4.Ke2?? (castling rights for White are '-' in FEN):
        emit('info depth 12 multipv 1 score cp 210 pv f6e4 d2d3 c6d4 e2e1');
        emit('bestmove f6e4');
      }
    });

    const bridge = new StockfishUciBridge(worker, 3);
    const diff = await compareMoves(startFen, 'e1e2', 'd2d3', 12, bridge);

    // 1. Refutation arrow extraction
    expect(diff.userMoveUci).toBe('e1e2');
    expect(diff.bookMoveUci).toBe('d2d3');
    expect(diff.refutationMoveUci).toBe('f6e4');
    expect(diff.refutationSan).toBe('Nxe4');

    // 2. Evaluations from user's perspective
    expect(diff.userEvalCp).toBe(-210);
    expect(diff.bookEvalCp).toBe(25);
    expect(diff.evalDeltaCp).toBe(235);

    // 3. 4-ply PVs recorded
    expect(diff.userPv).toEqual(['f6e4', 'd2d3', 'c6d4', 'e2e1']);
    expect(diff.bookPv).toEqual(['f8c5', 'e1g1', 'd7d6', 'b1c3']);

    // 4. Summary pills
    expect(diff.summaryDiffs).toContain('Lost castling rights');
    expect(diff.summaryDiffs).toContain('Opponent outpost on d4');
    expect(diff.summaryDiffs).toContain('Material delta: -1p');

    // 5. Square diffs
    const bySquare = new Map(diff.squareDiffs.map((d) => [d.square, d.status]));
    expect(bySquare.get('d4')).toBe('opponent-outpost');
    // Either e4 is opponent-outpost or material-lost, and squareDiffs includes control changes
    expect(
      diff.squareDiffs.some(
        (d) =>
          d.status === 'opponent-outpost' ||
          d.status === 'material-lost' ||
          d.status === 'lost-control' ||
          d.status === 'gained-control',
      ),
    ).toBe(true);
    expect(diff.squareDiffs.some((d) => d.status === 'lost-control')).toBe(true);
  });

  it('reports no refutation after a checkmating move', async () => {
    const beforeMate = 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2';
    const bridge = new StockfishUciBridge(createFallbackUciWorker(), 3);
    const diff = await compareMoves(beforeMate, 'd8h4', 'd7d5', 4, bridge);
    expect(diff).toMatchObject({ refutationMoveUci: '', refutationSan: '', userPv: [] });
  });

  it('negates side-to-move scores even when the user move is better than the book move', async () => {
    // 1.e4 c5 (White to move). User plays 2.Nf3, book is the Smith-Morra 2.d4.
    // Real Stockfish reports Black-to-move scores: -54 after 2.Nf3 (White +0.54) and +10 after 2.d4.
    const startFen = 'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';

    const { worker } = createMockUciWorker((posCmd, _goCmd, emit) => {
      if (posCmd.includes('5N2')) {
        emit('info depth 12 multipv 1 score cp -54 pv b8c6 f1b5 e7e6 b5c6');
        emit('bestmove b8c6');
      } else {
        emit('info depth 12 multipv 1 score cp 10 pv c5d4 c2c3 d4c3 b1c3');
        emit('bestmove c5d4');
      }
    });

    const bridge = new StockfishUciBridge(worker, 3);
    const diff = await compareMoves(startFen, 'g1f3', 'd2d4', 12, bridge);

    expect(diff.userEvalCp).toBe(54);
    expect(diff.bookEvalCp).toBe(-10);
    expect(diff.evalDeltaCp).toBe(-64);
  });

  it('marks captured squares as material-lost when captured piece square is vacated by opponent', async () => {
    // Same position after 1.e4 e5 2.Nf3 Nc6 3.Bc4 Nf6:
    // User mistake: 4.Ng5?! d5 5.exd5 Nxd5 6.Nxf7?? Kxf7 (White loses a Knight on f7 for a pawn = -2p)
    // Here let's test from 1.e4 e5 2.Nf3 Nc6 3.Bc4 Nf6:
    // User mistake: 4.Bxf7+?? (c4f7)
    //   PV (4 plies): 4...Kxf7 (e8f7) 5.Ng5+ (f3g5) 5...Kg8 (f7g8) 6.Nc3 (b1c3)
    //   Notice Black King captured on f7 and then retreated to g8, so f7 is not an outpost on c3..f6,
    //   meaning f7 is flagged directly as `material-lost`!
    const startFen = 'r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4';

    const { worker } = createMockUciWorker((posCmd, _goCmd, emit) => {
      if (posCmd.includes('2B1P3')) {
        // After book move 4.d3
        emit('info depth 10 multipv 1 score cp -15 pv f8c5 e1g1 d7d6 b1c3');
        emit('bestmove f8c5');
      } else {
        // After blunder 4.Bxf7+??
        emit('info depth 10 multipv 1 score cp 280 pv e8f7 f3g5 f7g8 b1c3');
        emit('bestmove e8f7');
      }
    });

    const bridge = new StockfishUciBridge(worker, 3);
    const diff = await diffMoves(startFen, 'c4f7', 'd2d3', { plies: 4, bridge });

    expect(diff.refutationMoveUci).toBe('e8f7');
    expect(diff.refutationSan).toBe('Kxf7');
    expect(diff.summaryDiffs).toContain('Material delta: -2p');
    expect(diff.squareDiffs).toContainEqual({ square: 'f7', status: 'material-lost' });
  });
});

describe('analyzePositionMultiPv — MultiPV 3 live analysis lines', () => {
  it('returns 3 ranked MultiPV lines with White-normalized evalCp, mate, pvUci, and 6-ply pvSan', async () => {
    const blackToMoveFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    const { worker } = createMockUciWorker((_pos, _go, emit) => {
      // Side to move is Black; score +145 means +1.45 for Black = -145 from White's perspective
      emit('info depth 12 multipv 1 score cp 145 pv c7c5 d2d4 c5d4 c2c3 d4c3 b1c3');
      emit('info depth 12 multipv 2 score mate -4 pv e7e5 g1f3 b8c6 f1b5 a7a6 b5a4');
      emit('info depth 12 multipv 3 score cp -30 pv e7e6 d2d4 d7d5 b1c3 g8f6 c1g5');
      emit('bestmove c7c5');
    });

    const bridge = new StockfishUciBridge(worker, 3);
    const lines = await analyzePositionMultiPv(blackToMoveFen, 12, 3, { bridge });

    expect(lines).toHaveLength(3);
    expect(lines[0]).toEqual({
      rank: 1,
      depth: 12,
      evalCp: -145,
      pvUci: ['c7c5', 'd2d4', 'c5d4', 'c2c3', 'd4c3', 'b1c3'],
      pvSan: ['c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3'],
    });
    expect(lines[1]!.rank).toBe(2);
    expect(lines[1]!.mate).toBe(4); // Black is getting mated in 4 => +M4 for White
    expect(lines[1]!.pvSan).toEqual(['e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4']);
    expect(lines[2]).toEqual({
      rank: 3,
      depth: 12,
      evalCp: 30,
      pvUci: ['e7e6', 'd2d4', 'd7d5', 'b1c3', 'g8f6', 'c1g5'],
      pvSan: ['e6', 'd4', 'd5', 'Nc3', 'Nf6', 'Bg5'],
    });
  });

  it('produces up to 6-ply continuations via the built-in fallback worker', async () => {
    const bridge = new StockfishUciBridge(createFallbackUciWorker(), 3);
    const lines = await analyzePositionMultiPv(
      'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -',
      4,
      3,
      { bridge },
    );
    expect(lines).toHaveLength(3);
    expect(lines[0]!.pvSan).toHaveLength(6);
    expect(lines[0]!.pvUci).toHaveLength(6);
    bridge.terminate();
  });
});

describe('square control, as shown in the legend (E2E_BUGS.md P1-1)', () => {
  it('3. Ba6? Nxa6 4. Qxd4 against 3. c3: the queen\'s squares belong to the user\'s move, the knight\'s to the book move', async () => {
    const fen = 'rnbqkbnr/pp1ppppp/8/8/3pP3/8/PPP2PPP/RNBQKBNR w KQkq - 0 3';
    const { worker } = createMockUciWorker((position, _go, emit) => {
      const afterMistake = position.includes('/B7/');
      emit(`info depth 12 multipv 1 score cp ${afterMistake ? 300 : 0} pv ${afterMistake ? 'b8a6 d1d4 e7e6 b1c3' : 'd4c3 b1c3 b8c6 g1f3'}`);
      emit(`bestmove ${afterMistake ? 'b8a6' : 'd4c3'}`);
    });
    const { squareDiffs } = await compareMoves(fen, 'f1a6', 'c2c3', { bridge: new StockfishUciBridge(worker) });
    const squares = (status: string) => squareDiffs.filter((d) => d.status === status).map((d) => d.square);
    // 4. Qxd4 reaches a7 and g7 only after the mistake; 5. Nf3 covers h4 only after the book move.
    expect(squares('gained-control')).toEqual(expect.arrayContaining(['a7', 'g7']));
    expect(squares('lost-control')).toContain('h4');
    expect(HIGHLIGHT_LABEL['gained-control']).toMatch(/your move/);
    expect(HIGHLIGHT_LABEL['gained-control']).not.toMatch(/book/);
    expect(HIGHLIGHT_LABEL['lost-control']).toMatch(/give up.*book move gets it/);
  });
});
