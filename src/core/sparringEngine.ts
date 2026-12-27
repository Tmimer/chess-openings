/**
 * The engine behind the sparring bot once the opponent's games end: Stockfish at limited strength on a bridge
 * (and Web Worker) of its own, so that the review and the rest of the app always get it at full strength.
 */
import { createFallbackUciWorker, StockfishUciBridge } from './stockfishDiffEngine';

/** Limited to 2100 or less, Stockfish settles on its move well before this depth. */
const BOT_DEPTH = 10;
/** Long enough to download and start the engine on a slow phone. */
const TIMEOUT_MS = 20_000;

export class EngineUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('Stockfish is not answering', options);
    this.name = 'EngineUnavailableError';
  }
}

export interface BotEngine {
  /** Start loading, so that the first move doesn't have to wait for it. */
  warmUp(): void;
  /**
   * A move (UCI) at about this rating. Rejects with {@link EngineUnavailableError} if the engine can't be
   * loaded or doesn't answer; the next call then starts a new one.
   */
  bestMove(fen: string, elo: number, signal: AbortSignal): Promise<string>;
  /** Shut the engine down. Using it again starts a new one. */
  dispose(): void;
}

export interface BotEngineOptions {
  createBridge?: () => StockfishUciBridge;
  timeoutMs?: number;
}

export function createBotEngine({
  createBridge = () => new StockfishUciBridge(undefined, 1, 1),
  timeoutMs = TIMEOUT_MS,
}: BotEngineOptions = {}): BotEngine {
  let current: StockfishUciBridge | null = null;
  const start = () => (current ??= createBridge());
  const dispose = () => {
    current?.terminate();
    current = null;
  };

  return {
    warmUp: () => void start().ensureInitialized(),
    dispose,
    async bestMove(fen, elo, signal) {
      signal.throwIfAborted();
      const bridge = start();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          bridge.evaluatePosition(fen, { depth: BOT_DEPTH, multiPv: 1, limitElo: elo, signal }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new EngineUnavailableError()), timeoutMs);
          }),
        ]);
        signal.throwIfAborted();
        // The stand-in plays nothing like Stockfish: the user decides whether to go on with it.
        if (result.cancelled || bridge.isFallbackEngine) throw new EngineUnavailableError();
        return result.bestMoveUci;
      } catch (err) {
        if (signal.aborted) throw err;
        if (current === bridge) dispose();
        throw err instanceof EngineUnavailableError ? err : new EngineUnavailableError({ cause: err });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** The built-in stand-in: legal moves that win material when they can, without Stockfish. */
export const createSimpleBotEngine = (): BotEngine =>
  createBotEngine({ createBridge: () => new StockfishUciBridge(createFallbackUciWorker(), 1) });
