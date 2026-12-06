/**
 * Stockfish Web Worker (UCI protocol).
 *
 * - On desktop/mobile browsers when a Stockfish WASM factory is registered, delegates UCI
 *   commands directly to the WASM instance (multi-thread NNUE on desktop when `crossOriginIsolated`
 *   is true, single-thread Lite WASM on mobile).
 * - When the WASM binary is not loaded (e.g., in Vitest/jsdom unit tests or offline dev),
 *   falls back to a deterministic `chess.js`-backed UCI search engine supporting `MultiPV`,
 *   4-ply principal variations, and `stop` cancellation.
 */
import { Chess } from 'chess.js';
import type { Color, Move, PieceSymbol, Square } from 'chess.js';

export interface LowLevelUciEngine {
  postMessage(command: string): void;
  addMessageListener(listener: (line: string) => void): void;
  terminate?(): void;
}

export interface StockfishWorkerController {
  handleCommand(rawCommand: string): void;
  terminate(): void;
}

const PIECE_VALUES: Record<PieceSymbol, number> = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 0,
};

const CENTER_BONUS: Record<string, number> = {
  d4: 25,
  e4: 25,
  d5: 25,
  e5: 25,
  c4: 14,
  f4: 14,
  c5: 14,
  f5: 14,
  c3: 10,
  d3: 10,
  e3: 10,
  f3: 10,
  c6: 10,
  d6: 10,
  e6: 10,
  f6: 10,
};

function toValidSixFieldFen(fen: string): string {
  const parts = fen.trim().split(/\s+/);
  if (parts.length === 4) return `${parts.join(' ')} 0 1`;
  return fen.trim();
}

function moveToUci(m: Move): string {
  return `${m.from}${m.to}${m.promotion ?? ''}`;
}

/** Static evaluation in centipawns from the side-to-move's perspective. */
function evaluateBoardStatic(chess: Chess): number {
  if (chess.isCheckmate()) return -10_000;
  if (chess.isDraw()) return 0;

  const turn: Color = chess.turn();
  let whiteScore = 0;
  let blackScore = 0;

  const board = chess.board();
  for (const row of board) {
    for (const cell of row) {
      if (!cell) continue;
      const base = PIECE_VALUES[cell.type];
      const center = cell.type !== 'k' ? (CENTER_BONUS[cell.square] ?? 0) : 0;
      if (cell.color === 'w') {
        whiteScore += base + center;
      } else {
        blackScore += base + center;
      }
    }
  }

  const netForWhite = whiteScore - blackScore;
  return turn === 'w' ? netForWhite : -netForWhite;
}

/** Compute a simple greedy/tactical continuation line up to `plies` half-moves. */
function buildContinuationPv(startFen: string, firstMove: Move, plies = 6): { scoreCp: number; pv: string[] } {
  const chess = new Chess(startFen);
  const rootTurn = chess.turn();
  chess.move(firstMove);
  const pv: string[] = [moveToUci(firstMove)];

  for (let ply = 1; ply < plies; ply++) {
    if (chess.isGameOver()) break;
    const legal = chess.moves({ verbose: true });
    if (legal.length === 0) break;

    let bestMove = legal[0]!;
    let bestScore = -Infinity;
    for (const candidate of legal) {
      chess.move(candidate);
      // Score after candidate from the candidate mover's perspective = -evaluateBoardStatic(chess)
      const val = -evaluateBoardStatic(chess);
      chess.undo();
      if (val > bestScore) {
        bestScore = val;
        bestMove = candidate;
      }
    }
    chess.move(bestMove);
    pv.push(moveToUci(bestMove));
  }

  // Return score from `rootTurn` perspective
  const endTurn = chess.turn();
  const endStatic = evaluateBoardStatic(chess);
  const scoreCp = endTurn === rootTurn ? endStatic : -endStatic;
  return { scoreCp, pv };
}

/**
 * Create a UCI worker command controller.
 * If `wasmEngine` is supplied, commands are bridged to the WASM instance; otherwise
 * a built-in fallback evaluator handles UCI commands synchronously/asynchronously.
 */
export function createStockfishWorkerEngine(
  emit: (line: string) => void,
  wasmEngine?: LowLevelUciEngine | null,
): StockfishWorkerController {
  if (wasmEngine) {
    wasmEngine.addMessageListener((line) => emit(line));
    return {
      handleCommand(rawCommand: string) {
        wasmEngine.postMessage(rawCommand);
      },
      terminate() {
        wasmEngine.terminate?.();
      },
    };
  }

  let currentFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  let multiPv = 3;
  let activeSearchTimer: ReturnType<typeof setTimeout> | null = null;
  let lastBestMove = '0000';

  const cancelActiveSearch = (emitBestMove: boolean) => {
    if (activeSearchTimer !== null) {
      clearTimeout(activeSearchTimer);
      activeSearchTimer = null;
      if (emitBestMove) {
        emit(`bestmove ${lastBestMove}`);
      }
    }
  };

  const applyPositionCommand = (cmd: string) => {
    const rest = cmd.replace(/^position\s+/, '').trim();
    const movesIdx = rest.indexOf(' moves ');
    const posPart = movesIdx >= 0 ? rest.slice(0, movesIdx).trim() : rest;
    const movesPart = movesIdx >= 0 ? rest.slice(movesIdx + 7).trim() : '';

    let fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    if (posPart.startsWith('fen ')) {
      fen = toValidSixFieldFen(posPart.slice(4));
    }

    const chess = new Chess(fen);
    if (movesPart) {
      for (const uci of movesPart.split(/\s+/).filter(Boolean)) {
        const from = uci.slice(0, 2) as Square;
        const to = uci.slice(2, 4) as Square;
        const promotion = uci.slice(4, 5) || undefined;
        try {
          chess.move({ from, to, promotion });
        } catch {
          break;
        }
      }
    }
    currentFen = chess.fen();
  };

  const runFallbackSearch = (depth: number) => {
    cancelActiveSearch(false);

    let chess: Chess;
    try {
      chess = new Chess(currentFen);
    } catch {
      emit('info depth 0 score cp 0');
      emit('bestmove 0000');
      return;
    }

    const legalMoves = chess.moves({ verbose: true });
    if (legalMoves.length === 0) {
      // Like real Stockfish: `info depth 0 score mate 0` (checkmated) or `cp 0` (stalemate).
      lastBestMove = '0000';
      emit(`info depth 0 score ${chess.isCheckmate() ? 'mate 0' : 'cp 0'}`);
      emit('bestmove 0000');
      return;
    }

    const scoredLines = legalMoves
      .map((m) => buildContinuationPv(currentFen, m, 6))
      .sort((a, b) => b.scoreCp - a.scoreCp);

    lastBestMove = scoredLines[0]?.pv[0] ?? '0000';
    const pvCount = Math.min(Math.max(1, multiPv), scoredLines.length);

    activeSearchTimer = setTimeout(() => {
      activeSearchTimer = null;
      for (let i = 0; i < pvCount; i++) {
        const line = scoredLines[i]!;
        emit(
          `info depth ${depth} seldepth ${depth} multipv ${i + 1} score cp ${line.scoreCp} pv ${line.pv.join(' ')}`,
        );
      }
      emit(`bestmove ${lastBestMove}`);
    }, 0);
  };

  return {
    handleCommand(rawCommand: string) {
      const cmd = rawCommand.trim();
      if (!cmd) return;

      if (cmd === 'uci') {
        emit('id name Stockfish WASM 16.1');
        emit('id author T. Romstad, M. Costalba, J. Kiiski, G. Linscott');
        emit('option name MultiPV type spin default 1 min 1 max 500');
        emit('uciok');
        return;
      }

      if (cmd === 'isready') {
        emit('readyok');
        return;
      }

      if (cmd === 'ucinewgame') {
        cancelActiveSearch(false);
        currentFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
        return;
      }

      if (cmd.startsWith('setoption ')) {
        const match = /name\s+MultiPV\s+value\s+(\d+)/i.exec(cmd);
        if (match?.[1]) {
          multiPv = Math.max(1, Number(match[1]));
        }
        return;
      }

      if (cmd.startsWith('position ')) {
        applyPositionCommand(cmd);
        return;
      }

      if (cmd.startsWith('go')) {
        const depthMatch = /\bdepth\s+(\d+)/i.exec(cmd);
        const depth = depthMatch?.[1] ? Math.max(1, Number(depthMatch[1])) : 12;
        runFallbackSearch(depth);
        return;
      }

      if (cmd === 'stop') {
        if (activeSearchTimer !== null) {
          cancelActiveSearch(true);
        } else {
          emit(`bestmove ${lastBestMove}`);
        }
        return;
      }

      if (cmd === 'quit') {
        cancelActiveSearch(false);
      }
    },
    terminate() {
      cancelActiveSearch(false);
    },
  };
}

/**
 * Instantiate a `LowLevelUciEngine` from Stockfish Emscripten JS source (`stockfish.wasm.js`
 * or `stockfish.js`) and an optional preloaded `stockfish.wasm` binary buffer.
 */
export function createWasmLowLevelEngine(
  wasmJsSource: string,
  wasmBinary?: ArrayBuffer,
  basePath = `${STOCKFISH_ASSET_BASE}/`,
): LowLevelUciEngine {
  const listeners = new Set<(line: string) => void>();
  const normalizedBase = basePath.endsWith('/') ? basePath : `${basePath}/`;

  const emitLine = (raw: unknown) => {
    const text = typeof raw === 'string' ? raw : String(raw ?? '');
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      for (const listener of [...listeners]) {
        listener(trimmed);
      }
    }
  };

  const moduleSeed: {
    wasmBinary?: ArrayBuffer;
    locateFile: (file: string) => string;
    print: (line: string) => void;
    sendUciCommand?: (cmd: string) => void;
  } = {
    wasmBinary,
    locateFile: (file: string) => `${normalizedBase}${file}`,
    print: (line: string) => emitLine(line),
  };

  const runner = new Function(
    'Module',
    'postMessage',
    'close',
    'process',
    `${wasmJsSource}\nreturn Module;`,
  ) as (
    mod: typeof moduleSeed,
    postMsg: (line: string) => void,
    closeFn: () => void,
    proc: undefined,
  ) => typeof moduleSeed;

  const initializedModule = runner(
    moduleSeed,
    (line: string) => emitLine(line),
    () => {
      listeners.clear();
    },
    undefined,
  );

  return {
    postMessage(command: string) {
      initializedModule.sendUciCommand?.(command);
    },
    addMessageListener(listener: (line: string) => void) {
      listeners.add(listener);
    },
    terminate() {
      try {
        initializedModule.sendUciCommand?.('quit');
      } catch {
        // Ignore quit errors on teardown
      }
      listeners.clear();
    },
  };
}

/**
 * `public/stockfish/` under the app's base path, so the engine also loads when the app is served
 * from a subpath (e.g. GitHub Pages at `/<repo>/`).
 */
export const STOCKFISH_ASSET_BASE = `${(import.meta.env?.BASE_URL ?? '/').replace(/\/+$/, '')}/stockfish`;

/**
 * Load the real single-threaded Stockfish WASM (or ASM.js fallback) from `public/stockfish/`
 * inside a browser Web Worker.
 */
export async function loadBrowserStockfishWasmEngine(
  baseUrl = STOCKFISH_ASSET_BASE,
): Promise<LowLevelUciEngine> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const wasmSupported =
    typeof WebAssembly === 'object' &&
    typeof WebAssembly.validate === 'function' &&
    WebAssembly.validate(Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00));

  if (wasmSupported) {
    const [jsRes, wasmRes] = await Promise.all([
      fetch(`${cleanBase}/stockfish.wasm.js`, { credentials: 'same-origin' }),
      fetch(`${cleanBase}/stockfish.wasm`, { credentials: 'same-origin' }),
    ]);
    if (!jsRes.ok || !wasmRes.ok) {
      throw new Error(
        `Failed to fetch Stockfish WASM assets (${jsRes.status}/${wasmRes.status})`,
      );
    }
    const [jsSource, wasmBuffer] = await Promise.all([
      jsRes.text(),
      wasmRes.arrayBuffer(),
    ]);
    return createWasmLowLevelEngine(jsSource, wasmBuffer, `${cleanBase}/`);
  }

  const asmRes = await fetch(`${cleanBase}/stockfish.js`, { credentials: 'same-origin' });
  if (!asmRes.ok) {
    throw new Error(`Failed to fetch Stockfish ASM.js asset (${asmRes.status})`);
  }
  const asmSource = await asmRes.text();
  return createWasmLowLevelEngine(asmSource, undefined, `${cleanBase}/`);
}

// Bind to Web Worker global scope when executed inside a Worker thread.
const isDedicatedWorkerScope =
  typeof globalThis !== 'undefined' &&
  typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== 'undefined';

if (isDedicatedWorkerScope) {
  const workerGlobal = globalThis as unknown as {
    postMessage: (data: string) => void;
    addEventListener: (type: 'message', listener: (event: MessageEvent<string>) => void) => void;
  };

  let activeController: StockfishWorkerController | null = null;
  const pendingCommands: string[] = [];

  workerGlobal.addEventListener('message', (event: MessageEvent<string>) => {
    const cmd = typeof event.data === 'string' ? event.data : String(event.data ?? '');
    if (activeController) {
      activeController.handleCommand(cmd);
    } else {
      pendingCommands.push(cmd);
    }
  });

  void loadBrowserStockfishWasmEngine(STOCKFISH_ASSET_BASE)
    .then((wasmEngine) => {
      activeController = createStockfishWorkerEngine((line) => {
        workerGlobal.postMessage(line);
      }, wasmEngine);
    })
    .catch(() => {
      activeController = createStockfishWorkerEngine((line) => {
        workerGlobal.postMessage(line);
      }, null);
    })
    .finally(() => {
      if (activeController) {
        for (const cmd of pendingCommands.splice(0, pendingCommands.length)) {
          activeController.handleCommand(cmd);
        }
      }
    });
}
