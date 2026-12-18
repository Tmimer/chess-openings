import { describe, expect, it, vi } from 'vitest';
import {
  CHESSCOM_BASE_BACKOFF_MS,
  CHESSCOM_POLITE_DELAY_MS,
  computeSharpnessAndCliff,
  createEmptyPersonalBook,
  indexGamesBatch,
  scanPersonalBookForVenomTasks,
  streamChessComArchives,
  streamLichessPersonalGames,
} from '../../src/core/personalBookEngine';
import type { IndexingProgress } from '../../src/core/personalBookEngine';
import { LichessAuthError, setLichessToken } from '../../src/core/lichessToken';
import type { LichessExplorerResponse } from '../../src/core/lichessAutoBuilder';
import { normalizeFen, STANDARD_START_FEN } from '../../src/core/pgnCompiler';
import type { NormalizedFen, VenomConfig } from '../../src/core/types';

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
      'https://lichess.org/api/games/user/DrVenom?moves=true&opening=true&since=1700000000000',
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
    // After 1.e4 c5 (ply 2 -> minimum 250 games at the default 1,000 gate)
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
