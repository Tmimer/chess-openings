import { describe, expect, it, vi } from 'vitest';
import {
  CHESSCOM_BASE_BACKOFF_MS,
  CHESSCOM_POLITE_DELAY_MS,
  computeSharpnessAndCliff,
  createEmptyPersonalBook,
  indexGamesBatch,
  sameIndexFilters,
  scanPersonalBookForVenomTasks,
  streamChessComArchives,
  streamLichessPersonalGames,
} from '../../src/core/personalBookEngine';
import type {
  ChessComArchiveGame,
  ChessComStreamerOptions,
  DualPersonalBooks,
  IndexingProgress,
  LichessNdjsonGame,
  ScanPersonalBookOptions,
} from '../../src/core/personalBookEngine';
import type { GameBatchIndexer } from '../../src/core/gameIndexer';
import { LichessRequestGate } from '../../src/core/lichessGate';
import { LichessAuthError, setLichessToken } from '../../src/core/lichessToken';
import type { LichessExplorerResponse } from '../../src/core/lichessAutoBuilder';
import { normalizeFen, STANDARD_START_FEN } from '../../src/core/pgnCompiler';
import type { NormalizedFen, PersonalBook, VenomConfig } from '../../src/core/types';

const TEST_CONFIG: VenomConfig = {
  ratings: [1600, 1800, 2000],
  speeds: ['blitz', 'rapid'],
  style: 'venomous',
  minOpponentFreq: 0.05,
  minSurpriseFreq: 0.015,
  maxSurpriseFreq: 0.15,
  maxEvalDropCp: 35,
  maxDepthPlies: 4,
};

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeChunkedNdjsonResponse(lines: string[]): Response {
  const encoder = new TextEncoder();
  // Split across arbitrary chunk boundaries (including mid-line splits) to test ReadableStream assembly
  const fullPayload = lines.join('\n') + '\n';
  const mid = Math.floor(fullPayload.length / 2);
  const chunks = [
    encoder.encode(fullPayload.slice(0, mid)),
    encoder.encode(fullPayload.slice(mid)),
  ];

  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]!);
      } else {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson' },
  });
}

describe('Chess.com Sequential Archive Streamer (`streamChessComArchives`)', () => {
  it('fetches monthly archives newest-to-oldest sequentially, skips sealed months, seals past months, and backs off on 429', async () => {
    const book = createEmptyPersonalBook({
      username: 'VenomPlayer',
      platform: 'chesscom',
      color: 'w',
      sealedArchiveMonths: ['2026/01'], // Already sealed -> must be skipped!
    });

    const fetchedUrls: string[] = [];
    const sleepLog: number[] = [];
    const progressEvents: IndexingProgress[] = [];
    let currentInFlight = 0;
    let maxInFlight = 0;
    let gave429OnMarch = false;

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      currentInFlight += 1;
      maxInFlight = Math.max(maxInFlight, currentInFlight);
      fetchedUrls.push(url);

      try {
        await new Promise((r) => setTimeout(r, 5));

        if (url.endsWith('/games/archives')) {
          return makeJsonResponse({
            archives: [
              'https://api.chess.com/pub/player/venomplayer/games/2026/01',
              'https://api.chess.com/pub/player/venomplayer/games/2026/02',
              'https://api.chess.com/pub/player/venomplayer/games/2026/03',
              'https://api.chess.com/pub/player/venomplayer/games/2026/04',
            ],
          });
        }

        if (url.endsWith('/2026/03') && !gave429OnMarch) {
          gave429OnMarch = true;
          return new Response('Rate limited', { status: 429 });
        }

        const monthTag = url.slice(-7);
        return makeJsonResponse({
          games: [
            {
              end_time: 1_775_000_000,
              rules: 'chess',
              white: { username: 'VenomPlayer', rating: 1850, result: 'win' },
              black: { username: `Opp_${monthTag}`, rating: 1800, result: 'checkmated' },
              pgn: `[Event "Live Chess"]\n[White "VenomPlayer"]\n[Black "Opp_${monthTag}"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 1-0`,
            },
          ],
        });
      } finally {
        currentInFlight -= 1;
      }
    });

    const sleepFn = vi.fn(async (ms: number) => {
      sleepLog.push(ms);
    });

    // Current date is in 2026/04, so 2026/02 and 2026/03 are strictly before current month
    const now = new Date('2026-04-15T12:00:00.000Z');

    await streamChessComArchives({
      book,
      fetchFn: mockFetch as unknown as typeof fetch,
      sleepFn,
      now,
      onProgress: (p) => progressEvents.push({ ...p }),
    });

    // 1. Strict single concurrency
    expect(maxInFlight).toBe(1);

    // 2. 2026/01 was skipped; 2026/04 -> 2026/03 (429 then retry) -> 2026/02 fetched newest-to-oldest
    expect(fetchedUrls).toEqual([
      'https://api.chess.com/pub/player/venomplayer/games/archives',
      'https://api.chess.com/pub/player/venomplayer/games/2026/04',
      'https://api.chess.com/pub/player/venomplayer/games/2026/03',
      'https://api.chess.com/pub/player/venomplayer/games/2026/03',
      'https://api.chess.com/pub/player/venomplayer/games/2026/02',
    ]);

    // 3. Polite 250ms delays between months + 1000ms exponential backoff on the 429
    expect(sleepLog).toContain(CHESSCOM_POLITE_DELAY_MS);
    expect(sleepLog).toContain(CHESSCOM_BASE_BACKOFF_MS);

    // 4. Past months (2026/02, 2026/03) are sealed; current month (2026/04) is NOT sealed
    expect(book.sealedArchiveMonths.sort()).toEqual(['2026/01', '2026/02', '2026/03']);
    expect(book.sealedArchiveMonths).not.toContain('2026/04');

    // 5. All 3 unsealed months' games were indexed with live progress
    expect(book.totalGamesIndexed).toBe(3);
    expect(progressEvents).toEqual([
      { monthsCompleted: 1, totalMonths: 3, gamesIndexed: 1 },
      { monthsCompleted: 2, totalMonths: 3, gamesIndexed: 2 },
      { monthsCompleted: 3, totalMonths: 3, gamesIndexed: 3 },
    ]);
  });
});

describe('Lichess NDJSON Streamer (`streamLichessPersonalGames`) & Ply-30 DAG Transpositions', () => {
  it('streams Lichess NDJSON line-by-line, merges transpositions into one DAG node, and caps at ply 30', async () => {
    const whiteBook = createEmptyPersonalBook({
      username: 'DrVenom',
      platform: 'lichess',
      color: 'w',
      lastSyncedTimestampMs: 1_700_000_000_000,
    });
    const blackBook = createEmptyPersonalBook({
      username: 'DrVenom',
      platform: 'lichess',
      color: 'b',
      lastSyncedTimestampMs: 1_700_000_000_000,
    });

    // Game 1: Italian via 1. e4 e5 2. Nf3 Nc6 3. Bc4
    // Game 2: Italian via Bishop's Opening 1. e4 e5 2. Bc4 Nc6 3. Nf3 (transposes to same FEN after ply 5!)
    // Game 3: Black game for DrVenom + >30 plies to verify ply-30 cap
    const longMoves = [
      'e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd3', 'd6',
      'O-O', 'O-O', 'Re1', 'a6', 'Bb3', 'Ba7', 'h3', 'h6', 'Nbd2', 'Re8',
      'Nf1', 'Be6', 'Bc2', 'Qd7', 'Ng3', 'Rad8', 'Be3', 'Bxe3', 'Rxe3', 'd5',
      // Plies 31..34 (beyond ply 30 cap):
      'exd5', 'Nxd5', 'Re1', 'Nf4',
    ].join(' ');

    const ndjsonLines = [
      JSON.stringify({
        id: 'g1',
        variant: 'standard',
        createdAt: 1_710_000_001_000,
        lastMoveAt: 1_710_000_050_000,
        winner: 'white',
        moves: 'e4 e5 Nf3 Nc6 Bc4 Nf6',
        players: {
          white: { user: { name: 'DrVenom' }, rating: 1900 },
          black: { user: { name: 'Bob' }, rating: 1850 },
        },
      }),
      JSON.stringify({
        id: 'g2',
        variant: 'standard',
        createdAt: 1_710_000_100_000,
        lastMoveAt: 1_710_000_200_000,
        winner: 'black',
        moves: 'e4 e5 Bc4 Nc6 Nf3 Bc5',
        players: {
          white: { user: { name: 'DrVenom' }, rating: 1905 },
          black: { user: { name: 'Alice' }, rating: 1950 },
        },
      }),
      JSON.stringify({
        id: 'g3',
        variant: 'standard',
        createdAt: 1_710_000_300_000,
        lastMoveAt: 1_710_000_400_000,
         status: 'draw',
        moves: longMoves,
        players: {
          white: { user: { name: 'Charlie' }, rating: 2000 },
          black: { user: { name: 'DrVenom' }, rating: 1910 },
        },
      }),
    ];

    let requestedUrl = '';
    let requestedAccept = '';
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = String(input);
      requestedAccept = String((init?.headers as Record<string, string>)?.['Accept'] ?? '');
      return makeChunkedNdjsonResponse(ndjsonLines);
    });

    await streamLichessPersonalGames({
      username: 'DrVenom',
      book: { white: whiteBook, black: blackBook },
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    expect(requestedUrl).toBe(
      'https://lichess.org/api/games/user/DrVenom?moves=true&opening=true&since=1700000000000&sort=dateAsc',
    );
    expect(requestedAccept).toBe('application/x-ndjson');

    expect(whiteBook.totalGamesIndexed).toBe(2);
    expect(blackBook.totalGamesIndexed).toBe(1);

    // Position after 1.e4 e5 2.Nf3 Nc6 3.Bc4 (reached via two different move orders in g1 and g2)
    const italianFen = normalizeFen(
      'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3',
    );
    const italianNode = whiteBook.nodes[italianFen]!;
    expect(italianNode).toBeDefined();
    expect(italianNode.totalGames).toBe(2);
    expect(italianNode.wins).toBe(1);
    expect(italianNode.losses).toBe(1);
    expect(Object.keys(italianNode.opponentMoves).sort()).toEqual(['f8c5', 'g8f6']);
    expect(italianNode.opponentMoves['g8f6']!.avgOpponentRating).toBe(1850);
    expect(italianNode.opponentMoves['f8c5']!.avgOpponentRating).toBe(1950);

    // Verify ply-30 cap in blackBook: 30 plies from start = at most 31 nodes along the single game path
    expect(Object.keys(blackBook.nodes).length).toBeLessThanOrEqual(31);
  });
});

describe('incremental sync', () => {
  const ccGame = (n: number, when: string, over: Partial<ChessComArchiveGame> = {}): ChessComArchiveGame => ({
    url: `https://www.chess.com/game/live/${n}`,
    end_time: Date.parse(when) / 1000,
    rules: 'chess',
    white: { username: 'Hero', rating: 1800, result: 'win' },
    black: { username: 'Opp', rating: 1700, result: 'resigned' },
    pgn: '[Result "1-0"]\n\n1. e4 e5 2. Nf3 1-0',
    ...over,
  });

  /** Chess.com with a changeable set of months; counts requests per month and the peak concurrency. */
  function chessCom(months: Record<string, ChessComArchiveGame[]>) {
    const fetched: string[] = [];
    let active = 0;
    let peak = 0;
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 1));
      active -= 1;
      if (url.endsWith('/archives')) {
        return makeJsonResponse({ archives: Object.keys(months).map((m) => `https://api.chess.com/pub/player/hero/games/${m}`) });
      }
      const month = url.slice(-7);
      fetched.push(month);
      return makeJsonResponse({ games: months[month] });
    }) as unknown as typeof fetch;
    const sync = (book: PersonalBook | DualPersonalBooks, now: string, over: Partial<ChessComStreamerOptions> = {}) =>
      streamChessComArchives({ username: 'Hero', book, fetchFn, sleepFn: async () => {}, now: new Date(now), ...over });
    return { months, fetched, sync, peak: () => peak };
  }
  const heroBook = (color: 'w' | 'b' = 'w', platform: 'chesscom' | 'lichess' = 'chesscom') =>
    createEmptyPersonalBook({ username: 'Hero', platform, color });
  const rootGames = (book: PersonalBook) => book.nodes[normalizeFen(STANDARD_START_FEN)]!.totalGames;

  it('counts each Chess.com game once when the current month is fetched again', async () => {
    const site = chessCom({ '2026/04': [ccGame(1, '2026-04-02'), ccGame(2, '2026-04-03')] });
    const book = heroBook();
    await site.sync(book, '2026-04-10');
    await site.sync(book, '2026-04-11');
    expect(book.totalGamesIndexed).toBe(2);

    // Game 3 ended before the last sync but showed up in the API only now.
    site.months['2026/04']!.push(ccGame(3, '2026-04-10'));
    site.months['2026/05'] = [ccGame(4, '2026-05-01')];
    await site.sync(book, '2026-05-02');
    expect(rootGames(book)).toBe(4);
    expect(book.sealedArchiveMonths).toEqual(['2026/04']);

    await site.sync(book, '2026-05-03');
    expect(book.totalGamesIndexed).toBe(4);
    expect(site.fetched.filter((m) => m === '2026/04')).toHaveLength(3); // sealed: not fetched a fourth time
    expect(Object.keys(book.archiveGameIds!)).toEqual(['2026/05']); // ids of sealed months are dropped
    expect(site.peak()).toBe(1);
  });

  it('counts each game once when months were un-sealed (partial time-control sync in the UI)', async () => {
    const blitz = ccGame(1, '2026-02-01');
    const rapid = ccGame(2, '2026-02-02');
    const site = chessCom({ '2026/02': [blitz] });
    let book = heroBook();
    await site.sync(book, '2026-04-10');
    book = { ...book, sealedArchiveMonths: [] };
    site.months['2026/02'] = [blitz, rapid];
    await site.sync(book, '2026-04-11');
    expect(book.totalGamesIndexed).toBe(2);
  });

  it('continues books from older versions, which have no game ids, without double counting', async () => {
    const site = chessCom({ '2026/04': [ccGame(1, '2026-04-02'), ccGame(2, '2026-04-12')] });
    const book = heroBook();
    book.totalGamesIndexed = 1;
    book.lastSyncedTimestampMs = Date.parse('2026-04-10');
    await site.sync(book, '2026-04-13');
    expect(book.totalGamesIndexed).toBe(2);
  });

  it('adds a new Black book next to an up-to-date White book', async () => {
    const asBlack = ccGame(2, '2026-04-03', {
      white: { username: 'Opp', rating: 1700, result: 'win' },
      black: { username: 'Hero', rating: 1800, result: 'resigned' },
    });
    const site = chessCom({ '2026/04': [ccGame(1, '2026-04-02'), asBlack] });
    const white = heroBook('w');
    await site.sync(white, '2026-04-10');
    const black = heroBook('b');
    await site.sync({ white, black }, '2026-04-11');
    expect([white.totalGamesIndexed, black.totalGamesIndexed]).toEqual([1, 1]);
  });

  it('does not seal months whose games never arrived (worker died)', async () => {
    const site = chessCom({ '2026/02': [ccGame(1, '2026-02-01')] });
    const book = heroBook();
    const broken: GameBatchIndexer = {
      begin: () => ({ indexBatch: async () => 1, finish: () => Promise.reject(new Error('worker died')) }),
    };
    await expect(site.sync(book, '2026-04-10', { indexer: broken })).rejects.toThrow('worker died');
    expect(book.sealedArchiveMonths).toEqual([]);
    expect(book.archiveGameIds).toBeUndefined();
    await site.sync(book, '2026-04-10');
    expect(book.totalGamesIndexed).toBe(1);
  });

  it('applies minDateMs and minRating, skips months before the date, and records the filters', async () => {
    const site = chessCom({
      '2026/01': [ccGame(1, '2026-01-05')],
      '2026/02': [
        ccGame(2, '2026-02-01'),
        ccGame(3, '2026-02-20'),
        ccGame(4, '2026-02-21', { black: { username: 'Weak', rating: 900, result: 'resigned' } }),
        ccGame(5, '2026-02-22', { black: { username: 'Unrated', result: 'resigned' } }),
      ],
    });
    const book = heroBook();
    const filters = { minDateMs: Date.parse('2026-02-15'), minRating: 1500 };
    await site.sync(book, '2026-04-10', filters);
    expect(site.fetched).toEqual(['2026/02']);
    expect(book.totalGamesIndexed).toBe(2); // 3 and the unrated opponent
    expect(book.sealedArchiveMonths).toEqual(['2026/02']);
    expect(sameIndexFilters(book, filters)).toBe(true);
    expect(sameIndexFilters(book, {})).toBe(false);
    expect(sameIndexFilters(heroBook(), {})).toBe(true);
  });

  const liGame = (id: string, createdAt: number, over: Partial<LichessNdjsonGame> = {}) =>
    JSON.stringify({
      id,
      variant: 'standard',
      createdAt,
      lastMoveAt: createdAt + 500,
      winner: 'white',
      moves: 'e4 e5 Nf3',
      players: { white: { user: { name: 'Hero' }, rating: 1800 }, black: { user: { name: 'Opp' }, rating: 1700 } },
      ...over,
    });

  /** Lichess, honoring `since` (inclusive, by start time) and answering oldest first. */
  function lichess(games: string[]) {
    const urls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      const since = Number(new URL(String(input)).searchParams.get('since'));
      const due = games.filter((g) => (JSON.parse(g) as LichessNdjsonGame).createdAt! >= since);
      return new Response(due.join('\n'));
    }) as unknown as typeof fetch;
    return { games, urls, fetchFn };
  }

  it('counts each Lichess game once and continues from the start time of the newest game', async () => {
    // Game a is a slow one: game b starts and ends while it is still running.
    const site = lichess([liGame('a', 1_000, { lastMoveAt: 9_000 })]);
    const book = heroBook('w', 'lichess');
    const sync = () => streamLichessPersonalGames({ username: 'Hero', book, fetchFn: site.fetchFn, gate: new LichessRequestGate() });
    await sync();
    site.games.push(liGame('b', 2_000));
    await sync();
    await sync();
    expect(book.totalGamesIndexed).toBe(2);
    expect(book.lastSyncedTimestampMs).toBe(2_000);
    expect(site.urls.map((u) => new URL(u).searchParams.get('since'))).toEqual(['0', '1000', '2000']);
  });

  it('resumes after a broken Lichess download without a gap', async () => {
    const games = [liGame('a', 1_000), liGame('b', 2_000), liGame('c', 3_000)];
    const book = heroBook('w', 'lichess');
    const breaking = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`${games[0]}\n${games[1]!.slice(0, 20)}`));
          },
          pull(controller) {
            controller.error(new TypeError('network lost'));
          },
        }, { highWaterMark: 0 }),
      )) as unknown as typeof fetch;
    const gate = new LichessRequestGate();
    await expect(streamLichessPersonalGames({ username: 'Hero', book, fetchFn: breaking, gate })).rejects.toThrow('network lost');
    expect(book.totalGamesIndexed).toBe(1);
    await streamLichessPersonalGames({ username: 'Hero', book, fetchFn: lichess(games).fetchFn, gate });
    expect(book.totalGamesIndexed).toBe(3);
  });

  it('starts at minDateMs, filters ratings, and waits out a 429', async () => {
    const site = lichess([
      liGame('old', 1_000),
      liGame('new', 6_000),
      liGame('weak', 7_000, { players: { white: { user: { name: 'Hero' } }, black: { user: { name: 'X' }, rating: 800 } } }),
    ]);
    const sleeps: number[] = [];
    let limited = true;
    const fetchFn = (async (...args: Parameters<typeof fetch>) => {
      if (limited) {
        limited = false;
        return new Response('', { status: 429 });
      }
      return site.fetchFn(...args);
    }) as typeof fetch;
    const book = heroBook('w', 'lichess');
    const gate = new LichessRequestGate({ sleepFn: async (ms) => void sleeps.push(ms) });
    await streamLichessPersonalGames({ username: 'Hero', book, fetchFn, gate, minDateMs: 5_000, minRating: 1_500 });
    expect(sleeps).toEqual([60_000]);
    expect(site.urls[0]).toContain('since=5000&');
    expect(book.totalGamesIndexed).toBe(1);
    expect(book.indexFilters).toEqual({ minDateMs: 5_000, minRating: 1_500 });
  });
});

describe('Personal-Biased Anti-Dry Venom Recommender (`computeSharpnessAndCliff` & `scanPersonalBookForVenomTasks`)', () => {
  it('computes Opponent Fragility Cliff and flags dry lines (`drawRate > 0.45` or flat MultiPV in symmetrical pawns)', () => {
    const symmetricalFen = normalizeFen(
      'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3',
    );
    const asymmetricalTacticalFen = normalizeFen(
      'r1bqkbnr/pp2pppp/2np4/2p5/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 0 4',
    );

    // 1. Symmetrical pawn structure with flat MultiPV (|PV[1] - PV[3]| = 8cp < 15cp) -> isDry: true
    const flatSym = computeSharpnessAndCliff([10, 6, 2], 0.25, symmetricalFen);
    expect(flatSym.isDry).toBe(true);
    expect(flatSym.opponentCliffCp).toBeLessThan(15);

    // 2. High draw rate (> 0.45) -> isDry: true
    const highDraw = computeSharpnessAndCliff([30, -20, -60], 0.52, asymmetricalTacticalFen);
    expect(highDraw.isDry).toBe(true);

    // 3. Sharp tactical position with steep Opponent Fragility Cliff (PV = [15, -95, -175]) and low draw rate
    const sharpLine = computeSharpnessAndCliff([15, -95, -175], 0.08, asymmetricalTacticalFen);
    expect(sharpLine.isDry).toBe(false);
    expect(sharpLine.opponentCliffCp).toBeGreaterThanOrEqual(100);
    expect(sharpLine.sharpnessIndex).toBeGreaterThan(flatSym.sharpnessIndex);
    expect(sharpLine.sharpnessIndex).toBeGreaterThan(70);
  });

  it('scans a PersonalBook to detect win-rate leaks, dry habits, and unpunished opponent mistakes, ranked by impact', async () => {
    const book = createEmptyPersonalBook({
      username: 'HeroPlayer',
      platform: 'lichess',
      color: 'w',
    });

    // Build personal history:
    //  - 12 games reaching `1. e4 e5 2. Nf3 Nc6` (Position A, 12 games):
    //    User habitually plays dry `3. Nc3` (Four Knights) with 8 draws, 2 wins, 2 losses (drawRate = 66.7%, winRate = 16.7% < 45% -> win-rate-leak!).
    //  - 8 games reaching `1. d4 d5` (Position B, 8 games):
    //    User habitually plays dry `2. Nf3` with 4 wins, 4 draws, 0 losses (winRate = 50% >= 45%, but drawRate = 50% > 45% and flat symmetrical MultiPV -> dry-habit-upgrade!).
    //  - 6 games reaching `1. e4 e5 2. Nf3 f6?!` (Position C, 6 games, Damiano's Defense mistake by opponent):
    //    User played timid `3. d3` instead of Stockfish's crushing refutation `3. Nxe5!` (+250cp cliff!).
    const batchPgns: string[] = [];

    // 12 games in Position A (`1. e4 e5 2. Nf3 Nc6 3. Nc3`)
    for (let i = 0; i < 12; i++) {
      const res = i < 2 ? '1-0' : i < 10 ? '1/2-1/2' : '0-1';
      batchPgns.push(
        `[White "HeroPlayer"]\n[Black "OppA"]\n[Result "${res}"]\n\n1. e4 e5 2. Nf3 Nc6 3. Nc3 Nf6 ${res}`,
      );
    }

    // 8 games in Position B (`1. d4 d5 2. Nf3`)
    for (let i = 0; i < 8; i++) {
      const res = i < 4 ? '1-0' : '1/2-1/2';
      batchPgns.push(
        `[White "HeroPlayer"]\n[Black "OppB"]\n[Result "${res}"]\n\n1. d4 d5 2. Nf3 Nf6 ${res}`,
      );
    }

    // 6 games in Position C (`1. e4 e5 2. Nf3 f6 3. d3`)
    for (let i = 0; i < 6; i++) {
      batchPgns.push(
        `[White "HeroPlayer"]\n[Black "OppC"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 f6 3. d3 Nc6 1-0`,
      );
    }

    indexGamesBatch(batchPgns, book);

    const posAFen = normalizeFen(
      'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3',
    );
    const posBFen = normalizeFen(
      'rnbqkbnr/ppp1pppp/8/3p4/3P4/8/PPP1PPPP/RNBQKBNR w KQkq - 0 2',
    );
    const posCFen = normalizeFen(
      'rnbqkbnr/pppp2pp/5p2/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 3',
    );
    const rootFen = normalizeFen(STANDARD_START_FEN);

    const explorerByFen: Record<string, LichessExplorerResponse> = {
      [rootFen]: {
        white: 500,
        draws: 200,
        black: 300,
        moves: [{ uci: 'e2e4', san: 'e4', white: 550, draws: 150, black: 300 }],
      },
      [posAFen]: {
        // After 1.e4 e5 2.Nf3 Nc6:
        //  - Nc3 (habit): drawish (30% W, 50% D, 20% B), 30% pick rate
        //  - d4 (Scotch Gambit / sideline, 6% pick rate): 59% W, 9% D, 32% B, sound (evalLossCp = 8)
        white: 10000,
        draws: 5000,
        black: 5000,
        moves: [
          { uci: 'b1c3', san: 'Nc3', white: 1800, draws: 3000, black: 1200 },
          { uci: 'd2d4', san: 'd4', white: 720, draws: 100, black: 380 },
          { uci: 'f1b5', san: 'Bb5', white: 5600, draws: 4000, black: 3200 },
        ],
      },
      [posBFen]: {
        // After 1.d4 d5:
        //  - Nf3 (habit): high draw rate (42% W, 48% D, 10% B), 35% pick rate
        //  - c4 (Queen's Gambit) or e4 (Blackmar-Diemer / sharp sideline):
        //    Let's include sound sharp sideline `c4` (6% in this club sample, 58% W, 10% D, 32% B)
        white: 10000,
        draws: 5000,
        black: 5000,
        moves: [
          { uci: 'g1f3', san: 'Nf3', white: 2940, draws: 3360, black: 700 },
          { uci: 'c2c4', san: 'c4', white: 800, draws: 140, black: 460 },
        ],
      },
      [posCFen]: {
        // After 1.e4 e5 2.Nf3 f6?!:
        //  - f3e5 (3.Nxe5! refutation): 72% W, 6% D, 22% B, 8% pick rate
        //  - d2d3 (3.d3 timid habit): 48% W, 20% D, 32% B, 40% pick rate
        white: 10000,
        draws: 3000,
        black: 7000,
        moves: [
          { uci: 'f3e5', san: 'Nxe5', white: 1160, draws: 100, black: 340 },
          { uci: 'd2d3', san: 'd3', white: 3840, draws: 1600, black: 2560 },
        ],
      },
    };

    const lichessFetcher = vi.fn(async (fen: NormalizedFen) => {
      return explorerByFen[fen] ?? { white: 0, draws: 0, black: 0, moves: [] };
    });

    const stockfishEvaluator = vi.fn(async (fen: NormalizedFen | string, moveUci?: string) => {
      if (fen === posCFen && !moveUci) {
        // Opponent's 2...f6?! blundered +220cp; only 3.Nxe5! punishes it (PV1=+220, PV2=+15, PV3=+5)
        return {
          multiPvEvalsCp: [220, 15, 5],
          evalCp: 220,
          bestMoveUci: 'f3e5',
          bestMoveSan: 'Nxe5',
        };
      }
      if (moveUci === 'd2d4' || moveUci === 'c2c4' || moveUci === 'f3e5') {
        // Sharp sideline with a huge Opponent Fragility Cliff (PV1=10, PV2=-95, PV3=-155)
        return {
          multiPvEvalsCp: [10, -95, -155],
          evalDropCp: 5,
        };
      }
      if (moveUci === 'd2d3') {
        // Timid 3.d3 against Damiano drops 190cp compared to 3.Nxe5!
        return {
          multiPvEvalsCp: [10, 5, 0],
          evalDropCp: 190,
        };
      }
      // Default flat symmetrical MultiPV for dry habits (Nc3, Nf3)
      return {
        multiPvEvalsCp: [8, 4, 2],
        evalDropCp: 10,
      };
    });

    const tasks = await scanPersonalBookForVenomTasks(
      book,
      lichessFetcher,
      stockfishEvaluator,
      TEST_CONFIG,
    );

    expect(tasks.length).toBeGreaterThanOrEqual(3);

    const leakTask = tasks.find((t) => t.fen === posAFen)!;
    expect(leakTask).toBeDefined();
    expect(leakTask.type).toBe('win-rate-leak');
    expect(leakTask.gamesReached).toBe(12);
    expect(leakTask.userCurrentMoveSan).toBe('Nc3');
    expect(leakTask.recommendedMoveSan).toBe('d4');
    expect(leakTask.recommendedMoveUci).toBe('d2d4');
    expect(leakTask.sharpnessIndex).toBeGreaterThan(70);
    expect(leakTask.opponentCliffCp).toBeGreaterThanOrEqual(100);

    const dryTask = tasks.find((t) => t.fen === posBFen)!;
    expect(dryTask).toBeDefined();
    expect(dryTask.type).toBe('dry-habit-upgrade');
    expect(dryTask.gamesReached).toBe(8);
    expect(dryTask.userCurrentMoveSan).toBe('Nf3');
    expect(dryTask.recommendedMoveSan).toBe('c4');

    const mistakeTask = tasks.find((t) => t.fen === posCFen)!;
    expect(mistakeTask).toBeDefined();
    expect(mistakeTask.type).toBe('unpunished-opponent-mistake');
    expect(mistakeTask.gamesReached).toBe(6);
    expect(mistakeTask.userCurrentMoveSan).toBe('d3');
    expect(mistakeTask.recommendedMoveSan).toBe('Nxe5');
    expect(mistakeTask.opponentCliffCp).toBeGreaterThanOrEqual(80);

    // Verify tasks are ranked descending by `gamesReached * venomScore`
    for (let i = 1; i < tasks.length; i++) {
      const prevImpact = tasks[i - 1]!.gamesReached * tasks[i - 1]!.venomScore;
      const curImpact = tasks[i]!.gamesReached * tasks[i]!.venomScore;
      expect(prevImpact).toBeGreaterThanOrEqual(curImpact);
    }
  });

  it('rejects 1-game and 50-game Lichess flukes and prefers battle-tested upgrades', async () => {
    const book = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
    indexGamesBatch(
      Array.from({ length: 6 }, () => '[White "Hero"][Black "Opp"][Result "0-1"]\n1. e4 c5 2. Nc3 Nc6 0-1'),
      book,
    );
    // After 1.e4 c5
    const sicilianFen = normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2');

    const explorer: LichessExplorerResponse = {
      white: 5200,
      draws: 1300,
      black: 3600,
      moves: [
        { uci: 'b1c3', san: 'Nc3', white: 1500, draws: 500, black: 2000 }, // habit
        { uci: 'g1f3', san: 'Nf3', white: 2650, draws: 750, black: 1600 }, // solid 53% over 5,000 games
        { uci: 'f2f4', san: 'f4', white: 1, draws: 0, black: 0 }, // 1-game 100% fluke
        { uci: 'b2b4', san: 'b4', white: 40, draws: 2, black: 8 }, // 50-game 80% fluke
      ],
    };
    const fetcher = vi.fn(async (fen: NormalizedFen) =>
      fen === sicilianFen ? explorer : { white: 0, draws: 0, black: 0, moves: [] },
    );
    // Candidate moves: sharp & sound. Node itself (no move): flat, so no "opponent mistake" task.
    const evaluator = vi.fn(async (_fen: NormalizedFen | string, moveUci?: string) =>
      moveUci
        ? { multiPvEvalsCp: [20, -80, -140], evalDropCp: 5 }
        : { multiPvEvalsCp: [20, 15, 10], evalCp: 20 },
    );

    const tasks = await scanPersonalBookForVenomTasks(book, fetcher, evaluator, TEST_CONFIG);
    const leak = tasks.find((t) => t.fen === sicilianFen);
    expect(leak?.type).toBe('win-rate-leak');
    expect(leak?.recommendedMoveSan).toBe('Nf3');
    expect(tasks.some((t) => t.recommendedMoveSan === 'f4' || t.recommendedMoveSan === 'b4')).toBe(false);
    // Flukes never reach the engine.
    const evaluatedUcis = evaluator.mock.calls.map((c) => (c as unknown[])[1]);
    expect(evaluatedUcis).not.toContain('f2f4');
    expect(evaluatedUcis).not.toContain('b2b4');
  });

  describe('task rules', () => {
    const sicilianFen = normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2');
    /** `wins` of 10 games with 1.e4 c5 2.Nc3; the rest are draws. */
    const bookWith = (wins: number) => {
      const book = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
      indexGamesBatch(
        Array.from({ length: 10 }, (_, i) => {
          const result = i < wins ? '1-0' : '1/2-1/2';
          return `[White "Hero"][Black "Opp"][Result "${result}"]\n1. e4 c5 2. Nc3 Nc6 ${result}`;
        }),
        book,
      );
      return book;
    };
    const move = (uci: string, san: string, white: number, draws: number, black: number) => ({ uci, san, white, draws, black });
    const scan = async (
      book: PersonalBook,
      moves: LichessExplorerResponse['moves'],
      engine: Record<string, { multiPvEvalsCp: number[]; evalDropCp?: number; evalCp?: number; bestMoveUci?: string }>,
      options?: ScanPersonalBookOptions,
    ) =>
      (
        await scanPersonalBookForVenomTasks(
          book,
          (fen) => (fen === sicilianFen ? { white: 0, draws: 0, black: 0, moves } : { white: 0, draws: 0, black: 0, moves: [] }),
          (_fen, uci) => engine[uci ?? 'position'] ?? { multiPvEvalsCp: [0, 0, 0], evalDropCp: 0 },
          TEST_CONFIG,
          options,
        )
      ).filter((t) => t.fen === sicilianFen);

    const dry = { multiPvEvalsCp: [5, 4, 3], evalDropCp: 5 };
    const sharp = { multiPvEvalsCp: [10, -95, -155], evalDropCp: 5 };
    const nc3 = move('b1c3', 'Nc3', 2000, 3000, 1000);

    it('reports no opponent mistake when the habit is fine, however good the position is', async () => {
      const tasks = await scan(bookWith(6), [nc3, move('g1f3', 'Nf3', 3000, 1000, 1000)], {
        position: { multiPvEvalsCp: [250, 20, 10], evalCp: 250, bestMoveUci: 'b1c3' },
        b1c3: { multiPvEvalsCp: [10, -95, -155], evalDropCp: 79 },
        g1f3: sharp,
      });
      expect(tasks).toEqual([]);
    });

    it('recommends the engine refutation, not the highest Venom Score, even if hardly anyone plays it', async () => {
      const [task] = await scan(
        bookWith(6),
        [nc3, move('g1f3', 'Nf3', 3000, 200, 1000), move('d2d4', 'd4', 3, 0, 1)],
        {
          position: { multiPvEvalsCp: [200, 10, 5], evalCp: 200, bestMoveUci: 'd2d4' },
          b1c3: { ...dry, evalDropCp: 80 },
          g1f3: sharp,
          d2d4: { multiPvEvalsCp: [-200, -300, -400], evalDropCp: 0 },
        },
      );
      expect(task).toMatchObject({
        type: 'unpunished-opponent-mistake',
        userCurrentMoveSan: 'Nc3',
        recommendedMoveUci: 'd2d4',
        recommendedMoveSan: 'd4',
        evalDropCp: 0,
      });
      expect(task!.lichessWinRate).toBeCloseTo((3 + 250) / (4 + 500), 3); // 4 games say next to nothing
      expect(task!.opponentCliffCp).toBeGreaterThanOrEqual(80);
      expect(task!.venomScore).toBeGreaterThan(0);
    });

    it('finds the refutation even when no candidate passes the soundness gate', async () => {
      const [task] = await scan(bookWith(6), [nc3], {
        position: { multiPvEvalsCp: [200, 10, 5], bestMoveUci: 'd2d4' },
        b1c3: { ...dry, evalDropCp: 150 },
      });
      expect(task).toMatchObject({ type: 'unpunished-opponent-mistake', recommendedMoveSan: 'd4' });
    });

    it('calls a drawish habit dry only below a 55 % score', async () => {
      const moves = [nc3, move('g1f3', 'Nf3', 4500, 200, 1000)];
      const engine = { b1c3: dry, g1f3: sharp };
      expect(await scan(bookWith(5), moves, engine)).toMatchObject([
        { type: 'dry-habit-upgrade', recommendedMoveSan: 'Nf3' },
      ]);
      expect(await scan(bookWith(6), moves, engine)).toEqual([]);
    });

    it('never recommends a sharper move that scores worse than the habit', async () => {
      const worse = [nc3, move('g1f3', 'Nf3', 2400, 200, 2400)]; // 48 %
      expect(await scan(bookWith(5), worse, { b1c3: dry, g1f3: sharp })).toEqual([]);
    });

    it('looks past a top Venom move that would not win more often', async () => {
      const book = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
      const line = (r: string) => `[White "Hero"][Black "Opp"][Result "${r}"]\n1. e4 c5 2. Nc3 Nc6 ${r}`;
      indexGamesBatch(Array.from({ length: 100 }, (_, i) => line(i < 44 ? '1-0' : '0-1')), book);
      const [task] = await scan(
        book,
        [nc3, move('d2d4', 'd4', 400, 100, 500), move('g1f3', 'Nf3', 30_000, 10_000, 14_000)],
        { b1c3: dry, d2d4: { multiPvEvalsCp: [0, -400, -500], evalDropCp: 0 }, g1f3: { multiPvEvalsCp: [10, -20, -30], evalDropCp: 0 } },
      );
      expect(task).toMatchObject({ type: 'win-rate-leak', recommendedMoveSan: 'Nf3' });
    });

    it('honors minGames, maxTasks and abort', async () => {
      const book = bookWith(5);
      const moves = [nc3, move('g1f3', 'Nf3', 4500, 200, 1000)];
      const engine = { b1c3: dry, g1f3: sharp };
      expect(await scan(book, moves, engine, { minGames: 11 })).toEqual([]);
      expect(await scan(book, moves, engine, { maxTasks: 0 })).toEqual([]);
      await expect(scan(book, moves, engine, { signal: AbortSignal.abort() })).rejects.toThrow();
    });

    it('stops at 40 tasks by default, starting with the most played positions', async () => {
      const book = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
      const openings = [...'abdegh'].flatMap((f) => ['3', '4'].flatMap((r) => ['a6', 'b6', 'c6', 'd6'].map((b) => `1. ${f}${r} ${b} 2. Nc3`)));
      openings.forEach((line, i) =>
        indexGamesBatch(Array.from({ length: 5 + (i % 3) }, () => `[White "Hero"][Black "O"][Result "0-1"]\n${line} 0-1`), book),
      );
      const fetcher = vi.fn((fen: NormalizedFen) =>
        fen === normalizeFen(STANDARD_START_FEN)
          ? { white: 0, draws: 0, black: 0, moves: [] }
          : { white: 0, draws: 0, black: 0, moves: [move('b1c3', 'Nc3', 1000, 500, 3000), move('g1f3', 'Nf3', 4500, 200, 1000)] },
      );
      const run = (options?: ScanPersonalBookOptions) =>
        scanPersonalBookForVenomTasks(book, fetcher, (_f, uci) => (uci === 'g1f3' ? sharp : dry), TEST_CONFIG, options);
      const capped = await run();
      expect(capped).toHaveLength(40);
      expect(fetcher.mock.calls.length).toBe(41); // 40 positions and the start position
      // 16 positions each with 7, 6 and 5 games: all of the first two groups are in.
      expect(capped.filter((t) => t.gamesReached >= 6)).toHaveLength(32);
      expect(await run({ maxTasks: 1000 })).toHaveLength(48);
    });
  });

  it('derives evalDropCp from side-to-move evals when the evaluator does not supply it', async () => {
    const book = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
    indexGamesBatch(
      Array.from({ length: 6 }, () => '[White "Hero"][Black "Opp"][Result "0-1"]\n1. e4 c5 2. Nc3 Nc6 0-1'),
      book,
    );
    const sicilianFen = normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2');
    const explorer: LichessExplorerResponse = {
      white: 6000,
      draws: 1500,
      black: 4500,
      moves: [
        { uci: 'b1c3', san: 'Nc3', white: 1500, draws: 500, black: 2000 },
        { uci: 'g1f3', san: 'Nf3', white: 2650, draws: 750, black: 1600 },
        // Flashy but unsound: great Lichess stats, Stockfish says it loses ~1.2 pawns
        { uci: 'd1h5', san: 'Qh5', white: 1900, draws: 100, black: 900 },
      ],
    };
    const contexts: Array<{ fenBefore?: NormalizedFen } | undefined> = [];
    // Scores are from the side to move after the move (Black), like a raw UCI engine.
    const evalAfter: Record<string, number> = { b1c3: -25, g1f3: -35, d1h5: 85 };
    const evaluator = vi.fn(
      async (_fen: NormalizedFen | string, moveUci?: string, context?: { fenBefore?: NormalizedFen }) => {
        contexts.push(context);
        return { multiPvEvalsCp: [0, -90, -150], evalCp: evalAfter[moveUci ?? ''] ?? 0 };
      },
    );

    const tasks = await scanPersonalBookForVenomTasks(
      book,
      async (fen) => (fen === sicilianFen ? explorer : { white: 0, draws: 0, black: 0, moves: [] }),
      evaluator,
      TEST_CONFIG,
    );
    const task = tasks.find((t) => t.fen === sicilianFen);
    expect(task?.recommendedMoveSan).toBe('Nf3');
    expect(task?.evalDropCp).toBe(0);
    expect(tasks.some((t) => t.recommendedMoveSan === 'Qh5')).toBe(false);
    expect(contexts.some((c) => c?.fenBefore === sicilianFen)).toBe(true);
  });

  it('attaches Bearer token when configured and falls back cleanly to Stockfish + PersonalBook on HTTP 401', async () => {
    let seenAuthHeader: string | undefined;
    const ndjsonFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenAuthHeader = (init?.headers as Record<string, string>)?.['Authorization'];
      return new Response('', {
        status: 200,
        headers: { 'Content-Type': 'application/x-ndjson' },
      });
    });

    setLichessToken('lip_ndjson_token');
    try {
      const bookForStream = createEmptyPersonalBook({
        username: 'TokenTester',
        platform: 'lichess',
        color: 'w',
      });
      await streamLichessPersonalGames({
        username: 'TokenTester',
        book: bookForStream,
        fetchFn: ndjsonFetch as unknown as typeof fetch,
      });
      expect(seenAuthHeader).toBe('Bearer lip_ndjson_token');
    } finally {
      setLichessToken('');
    }

    // Now test PersonalBook leak scanning when Lichess Explorer rejects with 401
    const book = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
    const leakGames = Array.from(
      { length: 6 },
      () => '[White "Hero"][Black "Opponent"][Result "0-1"]\n1. e4 c5 2. Nc3 Nc6 0-1',
    );
    indexGamesBatch(leakGames, book);

    const onAuthFallback = vi.fn();
    const tasks = await scanPersonalBookForVenomTasks(
      book,
      async () => {
        throw new LichessAuthError('Unauthorized');
      },
      async () => ({
        multiPvEvalsCp: [65, -25, -40],
        evalDropCp: 12,
        bestMoveUci: 'd2d4',
      }),
      TEST_CONFIG,
      { onAuthFallback },
    );

    expect(onAuthFallback).toHaveBeenCalledTimes(1);
    expect(Array.isArray(tasks)).toBe(true);
    expect(tasks.length).toBeGreaterThan(0);
    // The fallback runs the in-process JS engine for real (~2 s here, more than 5 s on CI runners).
  }, 30_000);
});
