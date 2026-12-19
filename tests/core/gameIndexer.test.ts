import { describe, expect, it, vi } from 'vitest';
import { createWorkerGameIndexer, inlineGameIndexer } from '../../src/core/gameIndexer';
import type { IndexerWorkerLike } from '../../src/core/gameIndexer';
import {
  createEmptyPersonalBook,
  streamChessComArchives,
  streamLichessPersonalGames,
} from '../../src/core/personalBookEngine';
import {
  createPgnIndexerSessionHandler,
  handlePgnIndexerWorkerMessage,
} from '../../src/workers/pgnIndexer.worker';
import type {
  ChessComArchiveGame,
  PgnIndexerSessionRequest,
  PgnIndexerSessionResponse,
  PgnIndexerWorkerResponse,
} from '../../src/workers/pgnIndexer.worker';

function chessComGame(white: string, black: string, moves: string, endTime: number): ChessComArchiveGame {
  return {
    pgn: `[White "${white}"]\n[Black "${black}"]\n[Result "1-0"]\n\n${moves} 1-0`,
    end_time: endTime,
    rules: 'chess',
    time_class: 'blitz',
    white: { username: white, rating: 2000, result: 'win' },
    black: { username: black, rating: 2000, result: 'checkmated' },
  };
}

/** In-process stand-in for `new Worker(pgnIndexer.worker.ts)`: same handler, async + cloned messages. */
function fakeIndexerWorker(): IndexerWorkerLike & { posted: PgnIndexerSessionRequest[] } {
  const handler = createPgnIndexerSessionHandler();
  const listeners: Array<(event: MessageEvent<PgnIndexerSessionResponse>) => void> = [];
  const posted: PgnIndexerSessionRequest[] = [];
  return {
    posted,
    postMessage(message) {
      const cloned = structuredClone(message);
      posted.push(cloned);
      setTimeout(() =>
        handler(cloned, (res) => {
          for (const l of listeners) l({ data: structuredClone(res) } as MessageEvent<PgnIndexerSessionResponse>);
        }),
      );
    },
    addEventListener(type: string, listener: unknown) {
      if (type === 'message') listeners.push(listener as (event: MessageEvent<PgnIndexerSessionResponse>) => void);
    },
    terminate: vi.fn(),
  } as IndexerWorkerLike & { posted: PgnIndexerSessionRequest[] };
}

function archiveFetch(months: Record<string, ChessComArchiveGame[]>, fetched: string[] = []) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    fetched.push(url);
    if (url.endsWith('/archives')) {
      return new Response(
        JSON.stringify({
          archives: Object.keys(months).map((m) => `https://api.chess.com/pub/player/hero/games/${m}`),
        }),
      );
    }
    const month = Object.keys(months).find((m) => url.endsWith(m));
    return new Response(JSON.stringify({ games: month ? months[month] : [] }));
  });
}

describe('pgnIndexer worker protocol', () => {
  it('legacy index-batch indexes both colors in one pass', () => {
    const responses: PgnIndexerWorkerResponse[] = [];
    handlePgnIndexerWorkerMessage(
      {
        type: 'index-batch',
        games: [
          chessComGame('Hero', 'Opp', '1. e4 e5', 1),
          chessComGame('Opp', 'Hero', '1. d4 d5', 2),
        ],
        whiteBook: createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' }),
        blackBook: createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'b' }),
      },
      (res) => responses.push(res),
    );
    const done = responses.at(-1)!;
    expect(done.type).toBe('complete');
    expect(done.whiteBook?.totalGamesIndexed).toBe(1);
    expect(done.blackBook?.totalGamesIndexed).toBe(1);
  });

  it('session protocol keeps books resident and honors routing', () => {
    const handle = createPgnIndexerSessionHandler();
    const out: PgnIndexerSessionResponse[] = [];
    const emit = (r: PgnIndexerSessionResponse) => out.push(r);
    handle(
      {
        type: 'session-begin',
        id: 1,
        whiteBook: createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' }),
        blackBook: createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'b' }),
      },
      emit,
    );
    const games = [chessComGame('Hero', 'Opp', '1. e4 e5', 1), chessComGame('Opp', 'Hero', '1. d4 d5', 2)];
    handle({ type: 'session-index', id: 2, games, routing: { sides: ['black'] } }, emit);
    handle({ type: 'session-index', id: 3, games: games.slice(0, 1) }, emit);
    handle({ type: 'session-snapshot', id: 4 }, emit);

    expect(out[1]).toEqual({ type: 'session-indexed', id: 2, newlyIndexed: 1, gamesIndexed: 1 });
    expect(out[2]).toEqual({ type: 'session-indexed', id: 3, newlyIndexed: 1, gamesIndexed: 2 });
    const snap = out[3] as Extract<PgnIndexerSessionResponse, { type: 'session-snapshot' }>;
    expect(snap.whiteBook?.totalGamesIndexed).toBe(1);
    expect(snap.blackBook?.totalGamesIndexed).toBe(1);
  });
});

describe('streamers with a Web Worker indexer', () => {
  it('indexes White and Black from one Chess.com pass in the worker and updates the caller books', async () => {
    const white = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
    const black = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'b' });
    const worker = fakeIndexerWorker();
    const indexer = createWorkerGameIndexer(() => worker);
    const progress: number[] = [];

    await streamChessComArchives({
      username: 'Hero',
      book: { white, black },
      fetchFn: archiveFetch({
        '2026/02': [chessComGame('Hero', 'A', '1. e4 c5 2. Nf3', 1_771_000_000)],
        '2026/03': [chessComGame('B', 'Hero', '1. d4 Nf6 2. c4', 1_773_000_000)],
      }) as unknown as typeof fetch,
      sleepFn: async () => {},
      now: new Date('2026-04-10T00:00:00Z'),
      indexer,
      onProgress: (p) => progress.push(p.gamesIndexed),
    });
    indexer.dispose?.();

    // Only game batches went to the worker between begin and snapshot.
    expect(worker.posted.map((m) => m.type)).toEqual([
      'session-begin',
      'session-index',
      'session-index',
      'session-snapshot',
    ]);
    expect(progress).toEqual([1, 2]);
    expect(white.totalGamesIndexed).toBe(1);
    expect(black.totalGamesIndexed).toBe(1);
    expect(Object.keys(white.nodes).length).toBeGreaterThan(1);
    // Main-thread bookkeeping survives the snapshot.
    expect(white.sealedArchiveMonths.sort()).toEqual(['2026/02', '2026/03']);
    expect(black.sealedArchiveMonths.sort()).toEqual(['2026/02', '2026/03']);
  });

  it('fetches a month sealed for only one color and indexes it into the other book only', async () => {
    const white = createEmptyPersonalBook({
      username: 'Hero',
      platform: 'chesscom',
      color: 'w',
      sealedArchiveMonths: ['2026/02'],
    });
    white.totalGamesIndexed = 7; // pretend 2026/02 was already indexed for White
    const black = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'b' });
    const fetched: string[] = [];

    await streamChessComArchives({
      username: 'Hero',
      book: { white, black },
      fetchFn: archiveFetch(
        {
          '2026/02': [
            chessComGame('Hero', 'A', '1. e4 e5', 1_771_000_000),
            chessComGame('B', 'Hero', '1. d4 d5', 1_771_000_500),
          ],
        },
        fetched,
      ) as unknown as typeof fetch,
      sleepFn: async () => {},
      now: new Date('2026-04-10T00:00:00Z'),
      indexer: inlineGameIndexer,
    });

    expect(fetched.some((u) => u.endsWith('2026/02'))).toBe(true);
    expect(white.totalGamesIndexed).toBe(7); // not double counted
    expect(black.totalGamesIndexed).toBe(1);
    expect(black.sealedArchiveMonths).toEqual(['2026/02']);
  });

  it('Lichess: one request from the older book, newer book skips games it already has', async () => {
    const white = createEmptyPersonalBook({
      username: 'Hero',
      platform: 'lichess',
      color: 'w',
      lastSyncedTimestampMs: 2_000,
    });
    white.totalGamesIndexed = 3;
    const black = createEmptyPersonalBook({
      username: 'Hero',
      platform: 'lichess',
      color: 'b',
      lastSyncedTimestampMs: 1_000,
    });
    const line = (id: string, w: string, b: string, at: number) =>
      JSON.stringify({
        id,
        variant: 'standard',
        createdAt: at,
        lastMoveAt: at,
        winner: 'white',
        moves: 'e4 e5 Nf3',
        players: { white: { user: { name: w } }, black: { user: { name: b } } },
      });
    let url = '';
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      url = String(input);
      return new Response(
        [
          line('old-white', 'Hero', 'X', 1_500), // White already has this one
          line('new-white', 'Hero', 'X', 2_500),
          line('black-1', 'X', 'Hero', 1_500),
        ].join('\n'),
      );
    });

    await streamLichessPersonalGames({
      username: 'Hero',
      book: { white, black },
      fetchFn: fetchFn as unknown as typeof fetch,
      indexer: createWorkerGameIndexer(() => fakeIndexerWorker()),
    });

    expect(url).toContain('since=1000');
    expect(white.totalGamesIndexed).toBe(4);
    expect(black.totalGamesIndexed).toBe(1);
  });

  it('fails instead of hanging when the worker script cannot be loaded', async () => {
    const onError: Array<(event: ErrorEvent) => void> = [];
    const dead: IndexerWorkerLike = {
      postMessage: () => void setTimeout(() => onError.forEach((l) => l({ message: 'script failed to load' } as ErrorEvent))),
      addEventListener: (type: string, listener: unknown) => {
        if (type === 'error') onError.push(listener as (event: ErrorEvent) => void);
      },
      terminate: vi.fn(),
    };
    const book = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
    await expect(
      streamChessComArchives({
        username: 'Hero',
        book,
        fetchFn: archiveFetch({ '2026/02': [chessComGame('Hero', 'A', '1. e4 e5', 1_771_000_000)] }) as unknown as typeof fetch,
        sleepFn: async () => {},
        now: new Date('2026-04-10T00:00:00Z'),
        indexer: createWorkerGameIndexer(() => dead),
      }),
    ).rejects.toThrow('script failed to load');
    expect(book.sealedArchiveMonths).toEqual([]);
  });

  it('keeps partial progress when the stream fails mid-way', async () => {
    const white = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
    let calls = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith('/archives')) {
        return new Response(
          JSON.stringify({
            archives: [
              'https://api.chess.com/pub/player/hero/games/2026/02',
              'https://api.chess.com/pub/player/hero/games/2026/03',
            ],
          }),
        );
      }
      calls += 1;
      if (calls === 2) return new Response('boom', { status: 500 });
      return new Response(JSON.stringify({ games: [chessComGame('Hero', 'A', '1. e4 e5', 1_773_000_000)] }));
    });

    await expect(
      streamChessComArchives({
        username: 'Hero',
        book: white,
        fetchFn: fetchFn as unknown as typeof fetch,
        sleepFn: async () => {},
        now: new Date('2026-04-10T00:00:00Z'),
        indexer: createWorkerGameIndexer(() => fakeIndexerWorker()),
      }),
    ).rejects.toThrow(/HTTP 500/);
    expect(white.totalGamesIndexed).toBe(1);
  });
});
