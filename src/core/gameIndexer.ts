/**
 * Pluggable game indexing for the Chess.com / Lichess streamers.
 *
 * - {@link inlineGameIndexer}: indexes synchronously on the calling thread, mutating the books
 *   in place (Vitest / Node, and the fallback when Web Workers are unavailable).
 * - {@link createWorkerGameIndexer}: runs `src/workers/pgnIndexer.worker.ts` as a real Web Worker.
 *   Books stay resident in the worker for the whole stream; only game batches and counts cross
 *   the thread boundary until a single snapshot is taken at the end.
 */
import {
  indexGameIntoPersonalBooks,
  type DualPersonalBooks,
  type GameRoutingOptions,
  type IndexableGameInput,
  type PgnIndexerSessionRequest,
  type PgnIndexerSessionResponse,
} from '../workers/pgnIndexer.worker';
import type { PersonalBook } from './types';

export interface GameIndexSession {
  /** Index a batch of games; resolves with the total games indexed across the session's books. */
  indexBatch(games: IndexableGameInput[], maxPlies: number, routing?: GameRoutingOptions): Promise<number>;
  /** Final book state. Must be called once, also after errors, to recover partial progress. */
  finish(): Promise<DualPersonalBooks>;
}

export interface GameBatchIndexer {
  begin(books: DualPersonalBooks): GameIndexSession;
  /** Release resources (terminates the worker, if any). */
  dispose?(): void;
}

function totalIndexed(books: DualPersonalBooks): number {
  return (books.white?.totalGamesIndexed ?? 0) + (books.black?.totalGamesIndexed ?? 0);
}

/** Synchronous, in-place indexer (default for core streamers). */
export const inlineGameIndexer: GameBatchIndexer = {
  begin(books) {
    return {
      async indexBatch(games, maxPlies, routing) {
        for (const game of games) indexGameIntoPersonalBooks(game, books, maxPlies, routing);
        return totalIndexed(books);
      },
      async finish() {
        return books;
      },
    };
  },
};

type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;

/** Minimal Worker surface (real `Worker` or a test double). */
export interface IndexerWorkerLike {
  postMessage(message: PgnIndexerSessionRequest): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<PgnIndexerSessionResponse>) => void): void;
  addEventListener(type: 'error', listener: (event: ErrorEvent) => void): void;
  terminate(): void;
}

/**
 * Web Worker indexer. One session at a time per instance; call `dispose()` when done.
 * Unexpected worker errors reject every pending request.
 */
export function createWorkerGameIndexer(
  workerFactory: () => IndexerWorkerLike = () =>
    new Worker(new URL('../workers/pgnIndexer.worker.ts', import.meta.url), {
      type: 'module',
    }) as unknown as IndexerWorkerLike,
): GameBatchIndexer {
  let worker: IndexerWorkerLike | null = null;
  let nextId = 1;
  // A worker that failed (e.g. its script didn't load) never answers again: fail requests instead of hanging.
  let workerError: Error | null = null;
  const pending = new Map<number, { resolve: (r: PgnIndexerSessionResponse) => void; reject: (e: unknown) => void }>();

  const getWorker = (): IndexerWorkerLike => {
    if (worker) return worker;
    const w = workerFactory();
    w.addEventListener('message', (event: MessageEvent<PgnIndexerSessionResponse>) => {
      const res = event.data;
      const waiter = pending.get(res.id);
      if (!waiter) return;
      pending.delete(res.id);
      if (res.type === 'session-error') waiter.reject(new Error(res.message));
      else waiter.resolve(res);
    });
    w.addEventListener('error', (event: ErrorEvent) => {
      workerError = new Error(event.message || 'PGN indexer worker failed');
      for (const waiter of pending.values()) waiter.reject(workerError);
      pending.clear();
    });
    worker = w;
    return w;
  };

  const request = (msg: WithoutId<PgnIndexerSessionRequest>): Promise<PgnIndexerSessionResponse> => {
    const id = nextId++;
    const w = getWorker();
    if (workerError) return Promise.reject(workerError);
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      w.postMessage({ ...msg, id } as PgnIndexerSessionRequest);
    });
  };

  return {
    begin(books) {
      const ready = request({ type: 'session-begin', whiteBook: books.white, blackBook: books.black });
      ready.catch(() => undefined); // reported by the calls below, which all await it
      return {
        async indexBatch(games, maxPlies, routing) {
          await ready;
          const res = await request({ type: 'session-index', games, maxPlies, routing });
          return res.type === 'session-indexed' ? res.gamesIndexed : totalIndexed(books);
        },
        async finish() {
          await ready;
          const res = await request({ type: 'session-snapshot' });
          if (res.type !== 'session-snapshot') return books;
          return { white: res.whiteBook, black: res.blackBook };
        },
      };
    },
    dispose() {
      worker?.terminate();
      worker = null;
      workerError = null;
      for (const waiter of pending.values()) waiter.reject(new DOMException('Indexer disposed', 'AbortError'));
      pending.clear();
    },
  };
}

/** Worker indexer in browsers, inline indexer in Vitest/Node or when Workers are unavailable. */
export function createDefaultGameIndexer(): GameBatchIndexer {
  const maybeProcess = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const isTestEnv =
    import.meta.env?.MODE === 'test' ||
    Boolean(maybeProcess?.env?.['VITEST'] || maybeProcess?.env?.['NODE_ENV'] === 'test');
  if (isTestEnv || typeof Worker === 'undefined') return inlineGameIndexer;
  try {
    return createWorkerGameIndexer();
  } catch {
    return inlineGameIndexer;
  }
}

/**
 * Copy the indexed state from `final` into the caller's book objects in place, keeping the main thread's
 * bookkeeping: sealed months and counted game ids (tracked by the streamer) and the latest sync time.
 */
export function applyIndexedBooks(target: DualPersonalBooks, final: DualPersonalBooks): void {
  const apply = (dst: PersonalBook | undefined, src: PersonalBook | undefined) => {
    if (!dst || !src || dst === src) return;
    const { sealedArchiveMonths, archiveGameIds } = dst;
    const lastSynced = Math.max(dst.lastSyncedTimestampMs, src.lastSyncedTimestampMs);
    Object.assign(dst, src);
    dst.sealedArchiveMonths = sealedArchiveMonths;
    if (archiveGameIds) dst.archiveGameIds = archiveGameIds;
    else delete dst.archiveGameIds;
    dst.lastSyncedTimestampMs = lastSynced;
  };
  apply(target.white, final.white);
  apply(target.black, final.black);
}
