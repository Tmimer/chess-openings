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
        emit('id name Stockfish 19 Lite WASM (Fallback)');
        emit('id author the Stockfish developers');
        emit('option name MultiPV type spin default 1 min 1 max 256');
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
 * `public/stockfish/` under the app's base path, so the engine also loads when the app is served
 * from a subpath (e.g. GitHub Pages at `/<repo>/`).
 */
export const STOCKFISH_ASSET_BASE = `${(import.meta.env?.BASE_URL ?? '/').replace(/\/+$/, '')}/stockfish`;

export type StockfishFlavor = 'lite-multi' | 'lite-single';

export interface StockfishRuntimeCapabilities {
  crossOriginIsolated: boolean;
  hasSharedArrayBuffer: boolean;
  hardwareConcurrency: number;
  isMobile: boolean;
  wasmSupported: boolean;
}

export interface StockfishEngineSelection {
  flavor: StockfishFlavor;
  scriptUrl: string;
  threads: number;
}

/** Detect browser runtime capabilities for choosing multi-threaded vs single-threaded NNUE WASM. */
export function detectStockfishCapabilities(): StockfishRuntimeCapabilities {
  const wasmSupported =
    typeof WebAssembly === 'object' &&
    typeof WebAssembly.validate === 'function' &&
    WebAssembly.validate(Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00));

  const crossOriginIsolated =
    typeof globalThis !== 'undefined' && Boolean((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated);

  const hasSharedArrayBuffer = typeof SharedArrayBuffer !== 'undefined';

  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const hardwareConcurrency = nav?.hardwareConcurrency ?? 1;
  const ua = nav?.userAgent ?? '';
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);

  return {
    crossOriginIsolated,
    hasSharedArrayBuffer,
    hardwareConcurrency,
    isMobile,
    wasmSupported,
  };
}

/**
 * Pick Stockfish 19 Lite multi-threaded NNUE on desktop when cross-origin isolation is active,
 * falling back to Stockfish 19 Lite single-threaded NNUE on mobile or non-isolated hosts
 * (such as GitHub Pages).
 */
export function selectStockfishEngineConfig(
  overrides?: Partial<StockfishRuntimeCapabilities>,
  baseUrl = STOCKFISH_ASSET_BASE,
): StockfishEngineSelection {
  const caps: StockfishRuntimeCapabilities = {
    ...detectStockfishCapabilities(),
    ...overrides,
  };
  const cleanBase = baseUrl.replace(/\/+$/, '');

  const canUseMultiThread =
    caps.wasmSupported &&
    caps.crossOriginIsolated &&
    caps.hasSharedArrayBuffer &&
    !caps.isMobile &&
    caps.hardwareConcurrency >= 2;

  if (canUseMultiThread) {
    const threads = Math.min(4, Math.max(2, Math.floor(caps.hardwareConcurrency / 2)));
    return {
      flavor: 'lite-multi',
      scriptUrl: `${cleanBase}/stockfish-19-lite.js`,
      threads,
    };
  }

  return {
    flavor: 'lite-single',
    scriptUrl: `${cleanBase}/stockfish-19-lite-single.js`,
    threads: 1,
  };
}

/**
 * Spawn a classic Web Worker running the selected Stockfish 19 Lite NNUE WASM build.
 * Classic workers are required so Emscripten pthreads can spawn helper workers from the same script URL.
 */
export function createBrowserStockfishWorker(baseUrl = STOCKFISH_ASSET_BASE): {
  worker: Worker;
  flavor: StockfishFlavor;
  threads: number;
} {
  const selection = selectStockfishEngineConfig(undefined, baseUrl);
  try {
    return {
      worker: new Worker(selection.scriptUrl),
      flavor: selection.flavor,
      threads: selection.threads,
    };
  } catch {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    return {
      worker: new Worker(`${cleanBase}/stockfish-19-lite-single.js`),
      flavor: 'lite-single',
      threads: 1,
    };
  }
}
