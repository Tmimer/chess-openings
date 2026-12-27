/**
 * Stockfish UCI bridge & 4-ply visual position diff engine.
 *
 * Invariant #4 (GEMINI.md):
 *  - Evaluate both the user's (mistaken) move and the repertoire book move.
 *  - Step 4 plies forward along `PV[0]` for each branch.
 *  - Extract `refutationMoveUci` and `refutationSan` (opponent's immediate punishment to `userMoveUci`).
 *  - Compare the resulting board states after 4 plies using `chess.js` to compute `squareDiffs`
 *    (`gained-control`, `lost-control`, `opponent-outpost`, `material-lost`) and human-readable
 *    `summaryDiffs` pills (e.g. `"Lost castling rights"`, `"Opponent outpost on d4"`, `"Material delta: -1p"`).
 */
import { Chess, SQUARES } from 'chess.js';
import type { Color, Move, PieceSymbol, Square } from 'chess.js';
import {
  createBrowserStockfishWorker,
  createStockfishWorkerEngine,
  STOCKFISH_ASSET_BASE,
} from '../workers/stockfish.worker';
import { abortReason } from './lichessGate';
import type { MoveDiffResult, NormalizedFen } from './types';

/* -------------------------------------------------------------------------- */
/* Part 2.1: UCI Worker Interface & Bridge                                    */
/* -------------------------------------------------------------------------- */

export interface UciMessageEvent {
  data: unknown;
}

export type UciMessageListener = (event: UciMessageEvent) => void;

/** Minimal Web Worker / mock worker contract speaking UCI lines over `postMessage`. */
export interface UciWorkerLike {
  postMessage(command: string): void;
  addEventListener(type: 'message', listener: UciMessageListener): void;
  removeEventListener(type: 'message', listener: UciMessageListener): void;
  terminate?(): void;
  /** Set by the bridge; real workers call it when their script can't be loaded or crashes. */
  onerror?: ((event: ErrorEvent) => unknown) | null;
}

export interface UciPvLine {
  multipv: number;
  depth: number;
  scoreCp: number;
  /** Mate distance in moves from side-to-move perspective (positive = side to move mates). */
  mate?: number;
  pv: string[];
}

export interface MultiPvLine {
  rank: 1 | 2 | 3;
  /** Search depth this line comes from. */
  depth?: number;
  /** Score in centipawns normalized to White's perspective (+ = White advantage, - = Black advantage). */
  evalCp: number;
  /** Optional mate distance in moves normalized to White's perspective (+M = White mates, -M = Black mates). */
  mate?: number;
  /** Up to 6 plies of UCI moves. */
  pvUci: string[];
  /** Up to 6 plies of SAN moves. */
  pvSan: string[];
}

export interface UciEvaluationResult {
  bestMoveUci: string;
  scoreCp: number;
  pv: string[];
  lines: UciPvLine[];
  /** A newer request took over (or the bridge was stopped): the other fields are incomplete. */
  cancelled?: boolean;
}

export interface EvaluatePositionOptions {
  depth?: number;
  /** Lines for this search only (default: the bridge's own setting). */
  multiPv?: number;
  /** Play this search at about this rating instead of at full strength ({@link MIN_LIMIT_ELO} to {@link MAX_LIMIT_ELO}). */
  limitElo?: number;
  /** Aborting stops the search and rejects the promise at once. */
  signal?: AbortSignal;
}

/** What the bundled Stockfish 19 accepts for `UCI_Elo`. */
export const MIN_LIMIT_ELO = 1320;
export const MAX_LIMIT_ELO = 3190;

/**
 * Create an in-process fallback UCI worker when the Stockfish WASM binary or browser
 * `Worker` is unavailable (e.g. in Vitest unit test environments).
 */
export function createFallbackUciWorker(): UciWorkerLike {
  const listeners = new Set<UciMessageListener>();
  const worker: UciWorkerLike = {
    postMessage(command: string) {
      controller.handleCommand(command);
    },
    addEventListener(_type: 'message', listener: UciMessageListener) {
      listeners.add(listener);
    },
    removeEventListener(_type: 'message', listener: UciMessageListener) {
      listeners.delete(listener);
    },
    terminate() {
      controller.terminate();
      listeners.clear();
    },
  };

  const controller = createStockfishWorkerEngine((line) => {
    const evt: UciMessageEvent = { data: line };
    for (const listener of [...listeners]) {
      listener(evt);
    }
  });

  return worker;
}

interface ActiveEvaluation {
  id: number;
  fen: string;
  depth: number;
  requestedMultiPv: number;
  /** `null` = full strength. */
  requestedElo: number | null;
  linesByMultiPv: Map<number, UciPvLine>;
  cancelled: boolean;
  dispatchedGo: boolean;
  /** True once any `info` line that can belong to this position arrived after this search's `go`. */
  sawInfo: boolean;
  /** Legal moves of `fen` (UCI), or `null` if the FEN can't be read. */
  legalMoves: Set<string> | null;
  resolve: (res: UciEvaluationResult) => void;
  reject: (err: unknown) => void;
}

/** "Mate in N" is stored as `±(10 000 - 10 * N)`. */
const MATE_SCORE_CP = 10_000;

/** Score of a position without legal moves, from the side to move: checkmated, or a draw by stalemate. */
function finishedGameScore(fen: string): number {
  try {
    return new Chess(fen).isCheck() ? -MATE_SCORE_CP : 0;
  } catch {
    return 0;
  }
}

/** A request waiting for the previous search to stop. */
interface PendingEvaluation {
  start: () => void;
  cancel: () => void;
}

const CANCELLED_RESULT: UciEvaluationResult = {
  bestMoveUci: '0000',
  scoreCp: 0,
  pv: [],
  lines: [],
  cancelled: true,
};

function legalUciMoves(fen: string): Set<string> | null {
  try {
    return new Set(
      new Chess(fen).moves({ verbose: true }).map((m) => `${m.from}${m.to}${m.promotion ?? ''}`),
    );
  } catch {
    return null;
  }
}

/**
 * Clean UCI bridge over a Web Worker (or mock / fallback worker).
 *
 * Features:
 *  - Configures `setoption name MultiPV value 3` on initialization.
 *  - Parses `info ... multipv <k> ... score cp|mate ... pv ...` and `bestmove`.
 *  - Automatic cancellation: if a new `evaluatePosition` request arrives while a search
 *    is currently in flight, immediately sends `'stop'` to cancel the prior search before
 *    starting the new search. Every earlier request settles with `cancelled: true`, also one that was still
 *    waiting for its turn.
 *  - UCI output doesn't say which search it belongs to. Late lines of a stopped search are dropped if their
 *    first move isn't legal in the current position (after one step forward or back it never is, because the
 *    other side is to move). If the engine didn't answer `stop` in time, its late `bestmove` is expected and
 *    discarded along with everything before it.
 *  - If the engine script fails, pending and later requests reject instead of waiting forever.
 */
export class StockfishUciBridge {
  private worker: UciWorkerLike;
  private readonly multiPv: number;
  private threads: number;
  private readonly customWorker: boolean;
  private fallbackTier: 'multi' | 'single' | 'js';
  private readonly sentCommands: string[] = [];
  private readonly boundOnMessage: UciMessageListener;

  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private initResolvers: Array<() => void> = [];

  private nextEvalId = 1;
  private activeEval: ActiveEvaluation | null = null;
  private pendingNextEval: PendingEvaluation | null = null;
  /** MultiPV value the engine is set to right now. */
  private currentMultiPv: number;
  /** Rating the engine is limited to right now; `null` = full strength. */
  private currentElo: number | null = null;
  private failure: Error | null = null;
  private terminated = false;
  /** Searches we gave up waiting for, whose `bestmove` is still to come. */
  private overdueBestMoves = 0;

  constructor(
    worker?: UciWorkerLike,
    multiPv = 3,
    threads?: number,
    options?: { allowFallbackOnError?: boolean },
  ) {
    if (worker) {
      this.worker = worker;
      this.threads = Math.max(1, threads ?? 1);
      this.customWorker = !options?.allowFallbackOnError;
      this.fallbackTier = options?.allowFallbackOnError ? 'single' : 'js';
    } else {
      const created = createDefaultWorkerWithFallback();
      this.worker = created.worker;
      this.threads = Math.max(1, threads ?? created.threads);
      this.customWorker = false;
      this.fallbackTier = created.tier;
    }
    this.multiPv = multiPv;
    this.currentMultiPv = multiPv;
    this.boundOnMessage = (event: UciMessageEvent) => {
      const raw = typeof event?.data === 'string' ? event.data : String(event?.data ?? '');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) this.handleEngineLine(trimmed);
      }
    };

    this.worker.addEventListener('message', this.boundOnMessage);
    this.worker.onerror = (event) => this.handleWorkerError(event);
  }

  private tryFallbackWorker(): boolean {
    if (this.customWorker || this.terminated || this.fallbackTier === 'js') return false;
    try {
      this.worker.removeEventListener('message', this.boundOnMessage);
      this.worker.onerror = null;
      this.worker.terminate?.();
    } catch {
      // Ignore cleanup errors on a broken worker.
    }
    if (this.fallbackTier === 'multi' && typeof Worker !== 'undefined') {
      try {
        this.worker = new Worker(`${STOCKFISH_ASSET_BASE}/stockfish-19-lite-single.js`);
        this.threads = 1;
        this.fallbackTier = 'single';
      } catch {
        this.worker = createFallbackUciWorker();
        this.threads = 1;
        this.fallbackTier = 'js';
      }
    } else {
      this.worker = createFallbackUciWorker();
      this.threads = 1;
      this.fallbackTier = 'js';
    }
    this.initialized = false;
    this.initPromise = null;
    this.initResolvers = [];
    this.overdueBestMoves = 0;
    this.currentMultiPv = this.multiPv;
    this.currentElo = null;
    this.failure = null;
    this.worker.addEventListener('message', this.boundOnMessage);
    this.worker.onerror = (event) => this.handleWorkerError(event);
    return true;
  }

  private handleWorkerError(event: ErrorEvent): void {
    if (this.tryFallbackWorker()) {
      const active = this.activeEval;
      if (active && !active.cancelled) {
        active.dispatchedGo = false;
        active.sawInfo = false;
        active.linesByMultiPv.clear();
        void this.ensureInitialized().then(() => {
          if (this.activeEval?.id !== active.id || active.cancelled || this.terminated) return;
          this.applySearchOptions(active);
          this.send(`position fen ${active.fen}`);
          active.dispatchedGo = true;
          this.send(`go depth ${active.depth}`);
        });
      }
      return;
    }
    this.failure = new Error(`The chess engine could not be loaded${event.message ? `: ${event.message}` : ''}`);
    const active = this.activeEval;
    const pending = this.pendingNextEval;
    this.activeEval = null;
    this.pendingNextEval = null;
    active?.reject(this.failure);
    pending?.start(); // rejects with `failure`
  }

  /** Stockfish could not be loaded, and the built-in stand-in (a very shallow search) answers instead. */
  get isFallbackEngine(): boolean {
    return !this.customWorker && this.fallbackTier === 'js';
  }

  /** Set MultiPV and strength for a search, if they differ from what the engine has now. */
  private applySearchOptions({ requestedMultiPv, requestedElo }: ActiveEvaluation): void {
    if (requestedMultiPv !== this.currentMultiPv) {
      this.send(`setoption name MultiPV value ${requestedMultiPv}`);
      this.currentMultiPv = requestedMultiPv;
    }
    if (requestedElo !== this.currentElo) {
      this.send(`setoption name UCI_LimitStrength value ${requestedElo !== null}`);
      if (requestedElo !== null) this.send(`setoption name UCI_Elo value ${requestedElo}`);
      this.currentElo = requestedElo;
    }
  }

  /** Commands sent to the underlying worker (useful for test inspection). */
  getCommandHistory(): readonly string[] {
    return this.sentCommands;
  }

  private send(cmd: string): void {
    this.sentCommands.push(cmd);
    this.worker.postMessage(cmd);
  }

  /** Ensure UCI handshake and `MultiPV` configuration have been sent. */
  ensureInitialized(): Promise<void> {
    if (this.initialized) return Promise.resolve();
    if (this.initPromise) return this.initPromise;

    this.initPromise = new Promise<void>((resolve) => {
      this.initResolvers.push(resolve);
      this.send('uci');
      if (this.threads > 1) {
        this.send(`setoption name Threads value ${this.threads}`);
      }
      this.send(`setoption name MultiPV value ${this.multiPv}`);
      this.send('isready');
      // Resolve on next microtask if a lightweight mock worker doesn't explicitly emit readyok
      if (!this.initialized) {
        queueMicrotask(() => {
          if (!this.initialized) {
            this.markInitialized();
          }
        });
      }
    });

    return this.initPromise;
  }

  private markInitialized(): void {
    if (this.initialized) return;
    this.initialized = true;
    const resolvers = this.initResolvers.splice(0, this.initResolvers.length);
    for (const r of resolvers) r();
  }

  /**
   * Cancel any currently running search by sending `stop` to the UCI worker.
   */
  stop(): void {
    const active = this.activeEval;
    if (!active || active.cancelled) return;
    active.cancelled = true;
    // Before `go` there is nothing to stop, and no `bestmove` would ever settle the request.
    if (active.dispatchedGo) this.send('stop');
    else this.finishActiveEvaluation('0000');
  }

  /**
   * Evaluate `fen` up to `depth` plies.
   * If a previous evaluation is still in flight on this bridge, sends `'stop'` to cancel it
   * and starts this new request as soon as the worker acknowledges or settles.
   *
   * Resolves with `cancelled: true` if a newer request took over. Rejects when `options.signal` aborts or the
   * engine failed to load.
   */
  evaluatePosition(
    fen: string,
    options: EvaluatePositionOptions = {},
  ): Promise<UciEvaluationResult> {
    const depth = options.depth ?? 12;
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.terminated) return Promise.resolve({ ...CANCELLED_RESULT });

    return new Promise<UciEvaluationResult>((resolvePromise, rejectPromise) => {
      const resolve = (res: UciEvaluationResult) => {
        signal?.removeEventListener('abort', onAbort);
        resolvePromise(res);
      };
      const reject = (err: unknown) => {
        signal?.removeEventListener('abort', onAbort);
        rejectPromise(err);
      };
      let own: ActiveEvaluation | null = null;
      const onAbort = () => {
        reject(abortReason(signal!));
        if (this.pendingNextEval === pending) this.pendingNextEval = null;
        // The engine still answers `stop` with a `bestmove`, which then ends this search for good.
        if (own && this.activeEval === own) this.stop();
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const dispatchSearch = (evalState: ActiveEvaluation) => {
        if (evalState.cancelled) return;
        this.applySearchOptions(evalState);
        evalState.dispatchedGo = true;
        this.send(`position fen ${evalState.fen}`);
        this.send(`go depth ${depth}`);
      };

      const startThisEval = () => {
        if (this.failure) {
          reject(this.failure);
          return;
        }
        const fullFen = toFullSixFieldFen(fen);
        const evalState: ActiveEvaluation = {
          id: this.nextEvalId++,
          fen: fullFen,
          legalMoves: legalUciMoves(fullFen),
          depth,
          requestedMultiPv: options.multiPv ?? this.multiPv,
          requestedElo:
            options.limitElo === undefined
              ? null
              : Math.round(Math.min(MAX_LIMIT_ELO, Math.max(MIN_LIMIT_ELO, options.limitElo))),
          linesByMultiPv: new Map<number, UciPvLine>(),
          cancelled: false,
          dispatchedGo: false,
          sawInfo: false,
          resolve,
          reject,
        };
        this.activeEval = evalState;
        own = evalState;

        const initP = this.ensureInitialized();
        if (this.initialized) {
          dispatchSearch(evalState);
        } else {
          void initP.then(() => {
            if (this.activeEval === evalState) {
              dispatchSearch(evalState);
            }
          });
        }
      };

      const pending: PendingEvaluation = {
        start: startThisEval,
        cancel: () => resolve({ ...CANCELLED_RESULT }),
      };
      if (this.activeEval) {
        // Only the newest request matters: whatever was still waiting is superseded.
        this.pendingNextEval?.cancel();
        // Preempt the in-flight request with `stop`.
        // Set `pendingNextEval` BEFORE `this.send('stop')` in case the worker responds
        // synchronously with `bestmove` inside `postMessage('stop')`.
        const previous = this.activeEval;
        this.pendingNextEval = pending;
        if (!previous.cancelled) {
          previous.cancelled = true;
          if (previous.dispatchedGo) {
            this.send('stop');
          } else {
            this.finishActiveEvaluation('0000');
            return;
          }
        }
        // Provide a short timeout fallback in case an async mock worker does not emit `bestmove` on `stop`
        if (this.activeEval === previous) {
          setTimeout(() => {
            if (this.activeEval === previous && this.pendingNextEval === pending) {
              this.overdueBestMoves += 1;
              this.finishActiveEvaluation('0000');
            }
          }, 250);
        }
      } else {
        startThisEval();
      }
    });
  }

  private handleEngineLine(line: string): void {
    if (line === 'uciok' || line === 'readyok') {
      this.markInitialized();
      return;
    }

    if (line.startsWith('info ')) {
      const active = this.activeEval;
      if (!active?.dispatchedGo) return;
      // Ignore engine chatter (`info string NNUE ...`) so it doesn't count as search output.
      if (line.startsWith('info string ')) return;
      const parsed = parseUciInfoLine(line);
      if (parsed && active.legalMoves && !active.legalMoves.has(parsed.pv[0]!)) return; // from an earlier search
      if (parsed || /^info\s+(?:depth|seldepth|nodes|score)\b/.test(line)) {
        active.sawInfo = true;
      }
      // A bound ("at least +0.35") is worth less than the exact score we may already have.
      const isBound = /\b(?:lower|upper)bound\b/.test(line);
      if (parsed && !(isBound && active.linesByMultiPv.has(parsed.multipv))) {
        active.linesByMultiPv.set(parsed.multipv, parsed);
      }
      return;
    }

    if (line.startsWith('bestmove ')) {
      // The Stockfish WASM build sometimes prints `bestmove` more than once per search. A
      // leftover duplicate arriving after the next `go` would end that search with no lines,
      // so only accept `bestmove` once the active search has produced output (every real
      // search prints at least `info depth 0`), or after we cancelled it ourselves.
      const active = this.activeEval;
      if (this.overdueBestMoves > 0 && !active?.cancelled) {
        this.overdueBestMoves -= 1;
        // Unless this search has really finished, the line belongs to the overdue one, and so does
        // everything that came before it.
        const finished = [...(active?.linesByMultiPv.values() ?? [])].some((l) => l.depth >= active!.depth);
        if (active && !finished) {
          active.linesByMultiPv.clear();
          active.sawInfo = false;
          return;
        }
      }
      if (!active || (!active.cancelled && (!active.dispatchedGo || !active.sawInfo))) return;
      const token = line.split(/\s+/)[1] ?? '0000';
      const bestMoveUci = token === '(none)' ? '0000' : token;
      if (!active.cancelled && active.legalMoves?.size && !active.legalMoves.has(bestMoveUci)) return;
      this.finishActiveEvaluation(bestMoveUci);
    }
  }

  private finishActiveEvaluation(bestMoveUci: string): void {
    const current = this.activeEval;
    if (!current) return;
    this.activeEval = null;

    const lines = [...current.linesByMultiPv.values()].sort((a, b) => a.multipv - b.multipv);
    const primary = lines[0];
    const pv = primary?.pv ?? (bestMoveUci !== '0000' ? [bestMoveUci] : []);
    const gameOver = !current.cancelled && current.legalMoves?.size === 0;
    const scoreCp = primary?.scoreCp ?? (gameOver ? finishedGameScore(current.fen) : 0);

    current.resolve({
      bestMoveUci: bestMoveUci !== '0000' ? bestMoveUci : (pv[0] ?? '0000'),
      scoreCp,
      pv,
      lines,
      cancelled: current.cancelled,
    });

    if (this.pendingNextEval) {
      const next = this.pendingNextEval;
      this.pendingNextEval = null;
      next.start();
    }
  }

  /** Shut the engine down. Open requests settle with `cancelled: true`, and so does every later one. */
  terminate(): void {
    this.terminated = true;
    const active = this.activeEval;
    const pending = this.pendingNextEval;
    this.activeEval = null;
    this.pendingNextEval = null;
    active?.resolve({ ...CANCELLED_RESULT });
    pending?.cancel();
    this.worker.removeEventListener?.('message', this.boundOnMessage);
    this.worker.terminate?.();
  }
}

/** Parse a UCI `info` line into `{ multipv, depth, scoreCp, pv }`. */
export function parseUciInfoLine(line: string): UciPvLine | null {
  if (!line.startsWith('info ')) return null;
  const pvMatch = /\bpv\s+([a-h][1-8][a-h][1-8][qrbn]?(?:\s+[a-h][1-8][a-h][1-8][qrbn]?)*)/i.exec(
    line,
  );
  if (!pvMatch?.[1]) return null;

  const depthMatch = /\bdepth\s+(\d+)/i.exec(line);
  const multipvMatch = /\bmultipv\s+(\d+)/i.exec(line);
  const cpMatch = /\bscore\s+cp\s+(-?\d+)/i.exec(line);
  const mateMatch = /\bscore\s+mate\s+(-?\d+)/i.exec(line);

  const depth = depthMatch?.[1] ? Number(depthMatch[1]) : 1;
  const multipv = multipvMatch?.[1] ? Number(multipvMatch[1]) : 1;

  let scoreCp = 0;
  let mate: number | undefined;
  if (cpMatch?.[1] !== undefined) {
    scoreCp = Number(cpMatch[1]);
  } else if (mateMatch?.[1] !== undefined) {
    const mateIn = Number(mateMatch[1]);
    mate = mateIn;
    // `mate 0` means the side to move is checkmated already.
    scoreCp = mateIn > 0 ? MATE_SCORE_CP - mateIn * 10 : -MATE_SCORE_CP - mateIn * 10;
  }

  const pv = pvMatch[1].trim().split(/\s+/).filter(Boolean);
  return mate !== undefined ? { multipv, depth, scoreCp, mate, pv } : { multipv, depth, scoreCp, pv };
}

function createDefaultWorkerWithFallback(): {
  worker: UciWorkerLike;
  threads: number;
  tier: 'multi' | 'single' | 'js';
} {
  // In unit test environments (Vitest/jsdom) or when WASM is not loaded, use the in-process fallback worker.
  const maybeProcess = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process;
  const isTestEnv =
    import.meta.env?.MODE === 'test' ||
    Boolean(maybeProcess?.env?.['VITEST'] || maybeProcess?.env?.['NODE_ENV'] === 'test');
  if (isTestEnv || typeof Worker === 'undefined') {
    return { worker: createFallbackUciWorker(), threads: 1, tier: 'js' };
  }
  try {
    const { worker, flavor, threads } = createBrowserStockfishWorker();
    return { worker, threads, tier: flavor === 'lite-multi' ? 'multi' : 'single' };
  } catch {
    return { worker: createFallbackUciWorker(), threads: 1, tier: 'js' };
  }
}

let defaultBridge: StockfishUciBridge | null = null;
let diffBridge: StockfishUciBridge | null = null;
let defaultBridgeOverridden = false;

/** Get or create the shared Stockfish UCI bridge. */
export function getDefaultStockfishBridge(): StockfishUciBridge {
  if (!defaultBridge) {
    defaultBridge = new StockfishUciBridge();
  }
  return defaultBridge;
}

/**
 * Bridge for {@link compareMoves}. Separate from the default one, because a bridge only runs its newest
 * request: the live engine panel and an open move comparison would keep cancelling each other.
 * Uses MultiPV 1 since move diffing only needs the principal variation.
 */
export function getDiffStockfishBridge(): StockfishUciBridge {
  if (defaultBridgeOverridden) return getDefaultStockfishBridge();
  diffBridge ??= new StockfishUciBridge(undefined, 1, 1);
  return diffBridge;
}

/** Override the shared Stockfish UCI bridge (or pass `null` to reset to default fallback). */
export function setDefaultStockfishBridge(bridge: StockfishUciBridge | null): void {
  defaultBridge = bridge;
  defaultBridgeOverridden = bridge !== null;
}

/* -------------------------------------------------------------------------- */
/* Part 2.2: 4-Ply Visual Diff Engine (`compareMoves` & `diffMoves`)          */
/* -------------------------------------------------------------------------- */

const PAWN_VALUES: Record<PieceSymbol, number> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 0,
};

/** Central and advanced outpost squares (`c3..f6`). */
const OUTPOST_CANDIDATE_SQUARES = new Set<string>([
  'c3',
  'd3',
  'e3',
  'f3',
  'c4',
  'd4',
  'e4',
  'f4',
  'c5',
  'd5',
  'e5',
  'f5',
  'c6',
  'd6',
  'e6',
  'f6',
]);

function toFullSixFieldFen(fen: string): string {
  const fields = fen.trim().split(/\s+/);
  if (fields.length === 4) {
    return `${fields.join(' ')} 0 1`;
  }
  return fen.trim();
}

function applyUciMove(chess: Chess, uci: string): Move | null {
  const trimmed = uci.trim();
  if (trimmed.length < 4) return null;
  const from = trimmed.slice(0, 2) as Square;
  const to = trimmed.slice(2, 4) as Square;
  const promotion = trimmed.slice(4, 5) || undefined;
  try {
    return chess.move({ from, to, promotion });
  } catch {
    return null;
  }
}

interface BranchTrace {
  afterInitialFen: string;
  endBoard: Chess;
  userCastled: boolean;
  userLostKingOrRookRightsWithoutCastling: boolean;
  capturedUserSquares: Set<Square>;
}

function traceBranch(
  rootFen: string,
  initialMoveUci: string,
  pv: string[],
  userColor: Color,
  plies: number,
): BranchTrace {
  const rootBoard = new Chess(toFullSixFieldFen(rootFen));
  const initialRights = rootBoard.getCastlingRights(userColor);
  const hadInitialRights = initialRights.k || initialRights.q;

  const firstMove = applyUciMove(rootBoard, initialMoveUci);
  if (!firstMove) {
    throw new Error(`Illegal move "${initialMoveUci}" from position "${rootFen}"`);
  }

  const afterInitialFen = rootBoard.fen();
  let userCastled =
    firstMove.color === userColor &&
    (firstMove.flags.includes('k') || firstMove.flags.includes('q'));

  const capturedUserSquares = new Set<Square>();

  // Step forward up to `plies` (4) half-moves along PV[0]
  for (const uci of pv.slice(0, plies)) {
    const move = applyUciMove(rootBoard, uci);
    if (!move) break;
    if (
      move.color === userColor &&
      (move.flags.includes('k') || move.flags.includes('q'))
    ) {
      userCastled = true;
    }
    if (move.color !== userColor && move.captured) {
      capturedUserSquares.add(move.to);
    }
  }

  const endRights = rootBoard.getCastlingRights(userColor);
  const hasEndRights = endRights.k || endRights.q;
  const userLostKingOrRookRightsWithoutCastling =
    hadInitialRights && !hasEndRights && !userCastled;

  return {
    afterInitialFen,
    endBoard: rootBoard,
    userCastled,
    userLostKingOrRookRightsWithoutCastling,
    capturedUserSquares,
  };
}

function computeNetMaterialPawns(chess: Chess, userColor: Color): number {
  let userPawns = 0;
  let oppPawns = 0;
  for (const row of chess.board()) {
    for (const cell of row) {
      if (!cell) continue;
      const val = PAWN_VALUES[cell.type];
      if (cell.color === userColor) userPawns += val;
      else oppPawns += val;
    }
  }
  return userPawns - oppPawns;
}

export interface CompareMovesOptions {
  /** Continuation length in plies along `PV[0]`. Defaults to `4`. */
  plies?: number;
  /** Stockfish search depth. Defaults to `12`. */
  depth?: number;
  /** Optional custom UCI bridge for testing or isolated worker execution. */
  bridge?: StockfishUciBridge;
  /** Optional AbortSignal. */
  signal?: AbortSignal;
}

export type DiffMovesOptions = CompareMovesOptions;

/**
 * Compare `userMoveUci` against `bookMoveUci` from `fen`, stepping 4 plies forward along `PV[0]`
 * for each branch.
 *
 * Rejects with an `AbortError` if `signal` aborts or a newer comparison takes over: there is never a result
 * built from a half-finished search, and no second search that would get in the newer one's way.
 *
 * @param fen Position before either move (4-field `NormalizedFen` or 6-field FEN)
 * @param userMoveUci User's move in UCI notation (e.g. `'d2d3'`)
 * @param bookMoveUci Repertoire book move in UCI notation (e.g. `'g1f3'`)
 * @param depthOrOptions Search depth (defaults to `12`) or options object
 * @param maybeBridge Optional explicit `StockfishUciBridge` instance
 */
export async function compareMoves(
  fen: string,
  userMoveUci: string,
  bookMoveUci: string,
  depthOrOptions?: number | CompareMovesOptions,
  maybeBridge?: StockfishUciBridge,
): Promise<MoveDiffResult> {
  const opts: CompareMovesOptions =
    typeof depthOrOptions === 'number'
      ? { depth: depthOrOptions, bridge: maybeBridge }
      : { ...(depthOrOptions ?? {}), bridge: maybeBridge ?? depthOrOptions?.bridge };

  const depth = opts.depth ?? 12;
  const plies = opts.plies ?? 4;
  const bridge = opts.bridge ?? getDiffStockfishBridge();
  const evaluate = async (board: Chess): Promise<UciEvaluationResult> => {
    const result = await bridge.evaluatePosition(board.fen(), { depth, multiPv: 1, signal: opts.signal });
    if (result.cancelled) throw new DOMException('Replaced by a newer analysis', 'AbortError');
    return result;
  };

  const fullRootFen = toFullSixFieldFen(fen);
  const rootChess = new Chess(fullRootFen);
  const userColor: Color = rootChess.turn();
  const opponentColor: Color = userColor === 'w' ? 'b' : 'w';

  const userAfterBoard = new Chess(fullRootFen);
  if (!applyUciMove(userAfterBoard, userMoveUci)) {
    throw new Error(`Illegal userMoveUci "${userMoveUci}" in position "${fen}"`);
  }

  const bookAfterBoard = new Chess(fullRootFen);
  if (!applyUciMove(bookAfterBoard, bookMoveUci)) {
    throw new Error(`Illegal bookMoveUci "${bookMoveUci}" in position "${fen}"`);
  }

  // Evaluate position after userMoveUci, then position after bookMoveUci
  const userEvalRes = await evaluate(userAfterBoard);
  const bookEvalRes = await evaluate(bookAfterBoard);

  const userPv = userEvalRes.pv.slice(0, plies);
  const bookPv = bookEvalRes.pv.slice(0, plies);

  // Extract immediate opponent refutation to userMoveUci (`PV[0][0]`)
  const refutation = applyUciMove(new Chess(userAfterBoard.fen()), userPv[0] ?? userEvalRes.bestMoveUci);
  const refutationMoveUci = refutation ? `${refutation.from}${refutation.to}${refutation.promotion ?? ''}` : '';
  const refutationSan = refutation?.san ?? '';

  // UCI scores are always from the side to move. After either candidate move it is the
  // opponent's turn, so both scores (and mate counts) must be negated to read them from the user's perspective.
  const userEvalCp = -userEvalRes.scoreCp;
  const bookEvalCp = -bookEvalRes.scoreCp;
  const userRawMate = userEvalRes.lines[0]?.mate;
  const bookRawMate = bookEvalRes.lines[0]?.mate;
  const userMate = userRawMate !== undefined ? -userRawMate : undefined;
  const bookMate = bookRawMate !== undefined ? -bookRawMate : undefined;
  const evalDeltaCp = bookEvalCp - userEvalCp;

  // Step 4 plies forward along PV[0] on both boards
  const userTrace = traceBranch(fullRootFen, userMoveUci, userPv, userColor, plies);
  const bookTrace = traceBranch(fullRootFen, bookMoveUci, bookPv, userColor, plies);

  const userEnd = userTrace.endBoard;
  const bookEnd = bookTrace.endBoard;

  // Compute material delta in pawns from user's perspective
  const userNetMat = computeNetMaterialPawns(userEnd, userColor);
  const bookNetMat = computeNetMaterialPawns(bookEnd, userColor);
  const materialDelta = userNetMat - bookNetMat;

  const squareDiffs: MoveDiffResult['squareDiffs'] = [];
  const assignedSquares = new Set<string>();
  const outpostSquares: string[] = [];

  // 1. Identify opponent outposts in central/advanced squares (`c3..f6`)
  for (const sq of SQUARES) {
    if (!OUTPOST_CANDIDATE_SQUARES.has(sq)) continue;
    const pieceInUser = userEnd.get(sq);
    const pieceInBook = bookEnd.get(sq);

    if (
      pieceInUser &&
      pieceInUser.color === opponentColor &&
      (!pieceInBook || pieceInBook.color !== opponentColor)
    ) {
      // Check if it's on an active outpost rank (ranks 3..5 for White user, 4..6 for Black user)
      const rank = Number(sq[1]);
      const isAdvancedForOpponent =
        userColor === 'w' ? rank >= 3 && rank <= 5 : rank >= 4 && rank <= 6;
      if (isAdvancedForOpponent) {
        squareDiffs.push({ square: sq, status: 'opponent-outpost' });
        assignedSquares.add(sq);
        outpostSquares.push(sq);
      }
    }
  }

  // 2. Identify `material-lost` squares when user lost material or had a piece captured
  if (materialDelta < 0 || userTrace.capturedUserSquares.size > 0) {
    for (const capSq of userTrace.capturedUserSquares) {
      if (!assignedSquares.has(capSq)) {
        squareDiffs.push({ square: capSq, status: 'material-lost' });
        assignedSquares.add(capSq);
      }
    }
    if (
      materialDelta < 0 &&
      !squareDiffs.some((d) => d.status === 'material-lost')
    ) {
      // Mark squares where the book branch kept a user piece that is missing in the user branch
      for (const sq of SQUARES) {
        if (assignedSquares.has(sq)) continue;
        const pBook = bookEnd.get(sq);
        const pUser = userEnd.get(sq);
        if (pBook?.color === userColor && pUser?.color !== userColor) {
          squareDiffs.push({ square: sq, status: 'material-lost' });
          assignedSquares.add(sq);
          break;
        }
      }
    }
  }

  // 3. Identify `lost-control` and `gained-control` across remaining squares
  for (const sq of SQUARES) {
    if (assignedSquares.has(sq)) continue;

    const userControlsInBook =
      bookEnd.isAttacked(sq, userColor) || bookEnd.get(sq)?.color === userColor;
    const userControlsInUser =
      userEnd.isAttacked(sq, userColor) || userEnd.get(sq)?.color === userColor;

    if (userControlsInBook && !userControlsInUser) {
      squareDiffs.push({ square: sq, status: 'lost-control' });
      assignedSquares.add(sq);
    } else if (!userControlsInBook && userControlsInUser) {
      squareDiffs.push({ square: sq, status: 'gained-control' });
      assignedSquares.add(sq);
    }
  }

  // Build human-readable `summaryDiffs` pills
  const summaryDiffs: string[] = [];

  const bookRetainedOrCastled =
    !bookTrace.userLostKingOrRookRightsWithoutCastling || bookTrace.userCastled;
  if (userTrace.userLostKingOrRookRightsWithoutCastling && bookRetainedOrCastled) {
    summaryDiffs.push('Lost castling rights');
  }

  for (const outpostSq of outpostSquares) {
    summaryDiffs.push(`Opponent outpost on ${outpostSq}`);
  }

  if (materialDelta !== 0) {
    const formatted = materialDelta > 0 ? `+${materialDelta}p` : `${materialDelta}p`;
    summaryDiffs.push(`Material delta: ${formatted}`);
  }

  return {
    userMoveUci,
    bookMoveUci,
    userEvalCp,
    bookEvalCp,
    ...(userMate !== undefined ? { userMate } : {}),
    ...(bookMate !== undefined ? { bookMate } : {}),
    evalDeltaCp,
    refutationMoveUci,
    refutationSan,
    userPv,
    bookPv,
    squareDiffs,
    summaryDiffs,
  };
}

/**
 * Compare the user's move with the book move from `fen` (Phase 0 / `DrillArena` signature).
 */
export function diffMoves(
  fen: NormalizedFen | string,
  userMoveUci: string,
  bookMoveUci: string,
  opts?: DiffMovesOptions,
): Promise<MoveDiffResult> {
  return compareMoves(fen, userMoveUci, bookMoveUci, opts);
}

export interface AnalyzeMultiPvOptions {
  /** Optional custom UCI bridge for testing or isolated worker execution. */
  bridge?: StockfishUciBridge;
  /** Optional AbortSignal to cancel evaluation. */
  signal?: AbortSignal;
  /** Maximum continuation plies to format into `pvUci` / `pvSan` (default `6`). */
  maxPlies?: number;
}

/**
 * Evaluate `fen` using Stockfish MultiPV and return up to `multiPv` (default 3)
 * principal variations with White-normalized centipawn/mate scores and 6-ply SAN lines.
 */
export async function analyzePositionMultiPv(
  fen: string,
  depth = 12,
  multiPv = 3,
  options: AnalyzeMultiPvOptions = {},
): Promise<MultiPvLine[]> {
  const bridge = options.bridge ?? getDefaultStockfishBridge();
  const clampedMultiPv = Math.min(3, Math.max(1, multiPv));
  const maxPlies = options.maxPlies ?? 6;
  const fullFen = toFullSixFieldFen(fen);
  const rootBoard = new Chess(fullFen);
  const turn = rootBoard.turn();

  const result = await bridge.evaluatePosition(fullFen, {
    depth,
    multiPv: clampedMultiPv,
    signal: options.signal,
  });

  if (result.cancelled) return [];

  const sortedLines = [...result.lines]
    .sort((a, b) => a.multipv - b.multipv)
    .slice(0, clampedMultiPv);

  return sortedLines.map((line, idx): MultiPvLine => {
    const rank = (idx + 1) as 1 | 2 | 3;
    const evalCp = turn === 'w' ? line.scoreCp : -line.scoreCp;
    const mate =
      line.mate !== undefined ? (turn === 'w' ? line.mate : -line.mate) : undefined;

    const sim = new Chess(fullFen);
    const pvUci: string[] = [];
    const pvSan: string[] = [];
    for (const rawUci of line.pv.slice(0, maxPlies)) {
      const move = applyUciMove(sim, rawUci);
      if (!move) break;
      pvUci.push(`${move.from}${move.to}${move.promotion ?? ''}`);
      pvSan.push(move.san);
    }

    return mate !== undefined
      ? { rank, depth: line.depth, evalCp, mate, pvUci, pvSan }
      : { rank, depth: line.depth, evalCp, pvUci, pvSan };
  });
}
