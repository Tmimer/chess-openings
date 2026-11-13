import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
  DexieExplorerCache,
  LICHESS_TOKEN_STORAGE_KEY,
  LichessAuthError,
  LichessExplorerQueue,
  autoBuildRepertoireBranch,
  buildRepertoire,
  computeSurpriseBonus,
  computeVenomScore,
  rankCandidates,
  setLichessToken,
} from '../../src/core/lichessAutoBuilder';
import { createEmptyPersonalBook, indexGamesBatch } from '../../src/core/personalBookEngine';
import type { LichessExplorerResponse } from '../../src/core/lichessAutoBuilder';
import { normalizeFen, STANDARD_START_FEN } from '../../src/core/pgnCompiler';
import type { VenomConfig } from '../../src/core/types';

const BASE_CONFIG: VenomConfig = {
  ratings: [1600, 1800, 2000],
  speeds: ['blitz', 'rapid'],
  style: 'venomous',
  minOpponentFreq: 0.05,
  minSurpriseFreq: 0.015,
  maxSurpriseFreq: 0.15,
  maxEvalDropCp: 35,
  maxDepthPlies: 3,
};

function makeJsonResponse(body: LichessExplorerResponse, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('LichessExplorerQueue — rate-limit serialization, caching, and 429 backoff', () => {
  it('serializes concurrent requests through a single-concurrency queue (peakConcurrency === 1)', async () => {
    const events: string[] = [];
    let currentInFlight = 0;
    let maxInFlight = 0;

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      currentInFlight += 1;
      maxInFlight = Math.max(maxInFlight, currentInFlight);
      events.push(`start:${url}`);

      await new Promise((r) => setTimeout(r, 15));

      events.push(`end:${url}`);
      currentInFlight -= 1;
      return makeJsonResponse({
        white: 100,
        draws: 50,
        black: 100,
        moves: [{ uci: 'e2e4', san: 'e4', white: 55, draws: 20, black: 25 }],
      });
    });

    const queue = new LichessExplorerQueue({
      fetchFn: mockFetch as unknown as typeof fetch,
      cache: new DexieExplorerCache(`cache-serial-${Date.now()}`),
    });

    const fens = [
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
      'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
    ];

    const results = await Promise.all(
      fens.map((fen) => queue.enqueue({ fen, ratings: [1800], speeds: ['blitz'] })),
    );

    expect(results).toHaveLength(3);
    expect(maxInFlight).toBe(1);
    expect(queue.peakConcurrency).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    // Verify strict FIFO non-overlapping start/end sequence: start0, end0, start1, end1, start2, end2
    expect(events[0]).toMatch(/^start:/);
    expect(events[1]).toMatch(/^end:/);
    expect(events[2]).toMatch(/^start:/);
    expect(events[3]).toMatch(/^end:/);
    expect(events[4]).toMatch(/^start:/);
    expect(events[5]).toMatch(/^end:/);
  });

  it('serves repeated queries from the local/IndexedDB cache without re-fetching', async () => {
    const mockFetch = vi.fn(async () =>
      makeJsonResponse({
        white: 500,
        draws: 200,
        black: 300,
        moves: [{ uci: 'e2e4', san: 'e4', white: 280, draws: 100, black: 120 }],
      }),
    );

    const cache = new DexieExplorerCache(`cache-idb-${Date.now()}`);
    const queue = new LichessExplorerQueue({
      fetchFn: mockFetch as unknown as typeof fetch,
      cache,
    });

    // Same position with different move counters collapses to the same 4-field FEN cache key
    const first = await queue.enqueue({
      fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      ratings: [1800, 1600],
      speeds: ['rapid', 'blitz'],
    });
    const second = await queue.enqueue({
      fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 8 15',
      ratings: [1600, 1800],
      speeds: ['blitz', 'rapid'],
    });

    expect(first).toEqual(second);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('backs off for 60 seconds (60_000 ms) on HTTP 429 before retrying and holds queued requests', async () => {
    const sleepCalls: number[] = [];
    const callOrder: string[] = [];
    let firstCall = true;

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (firstCall) {
        firstCall = false;
        callOrder.push('fetch-1-429');
        return new Response('Too Many Requests', { status: 429 });
      }
      callOrder.push(`fetch-200:${url.includes('4P3') ? 'pos2' : 'pos1'}`);
      return makeJsonResponse({
        white: 100,
        draws: 50,
        black: 50,
        moves: [{ uci: 'e2e4', san: 'e4', white: 60, draws: 20, black: 20 }],
      });
    });

    const sleepFn = vi.fn(async (ms: number) => {
      sleepCalls.push(ms);
      callOrder.push(`sleep:${ms}`);
    });

    const queue = new LichessExplorerQueue({
      fetchFn: mockFetch as unknown as typeof fetch,
      sleepFn,
      cache: new DexieExplorerCache(`cache-429-${Date.now()}`),
    });

    const p1 = queue.enqueue({
      fen: STANDARD_START_FEN,
      ratings: [1800],
      speeds: ['blitz'],
    });
    const p2 = queue.enqueue({
      fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
      ratings: [1800],
      speeds: ['blitz'],
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.moves).toHaveLength(1);
    expect(r2.moves).toHaveLength(1);
    expect(sleepCalls).toEqual([DEFAULT_RATE_LIMIT_BACKOFF_MS]);
    expect(DEFAULT_RATE_LIMIT_BACKOFF_MS).toBe(60_000);
    expect(callOrder).toEqual([
      'fetch-1-429',
      'sleep:60000',
      'fetch-200:pos1',
      'fetch-200:pos2',
    ]);
  });
});

describe('computeVenomScore — surprise bonus, mode ranking, and soundness gate', () => {
  it('peaks surprise bonus when pick frequency is between minSurpriseFreq (1.5%) and maxSurpriseFreq (15%)', () => {
    const inBand = computeSurpriseBonus(0.05, BASE_CONFIG);
    const rare = computeSurpriseBonus(0.003, BASE_CONFIG);
    const mainline = computeSurpriseBonus(0.6, BASE_CONFIG);

    expect(inBand).toBeGreaterThan(0.85);
    expect(inBand).toBeGreaterThan(rare);
    expect(inBand).toBeGreaterThan(mainline);
    expect(mainline).toBe(0);
  });

  it('ranks a sound 5%-frequency high-win sideline above a drawish 60% mainline in venomous mode', () => {
    // Drawish 60% mainline: 48% win, 38% draw, 60% pick rate, 0cp eval loss
    const mainlineScore = computeVenomScore(
      { winRate: 0.48, drawRate: 0.38, pickRate: 0.6 },
      BASE_CONFIG,
      0,
    );

    // Sound 5% high-win sideline: 57% win, 10% draw, 5% pick rate, 12cp eval loss (<= 35cp gate)
    const sidelineScore = computeVenomScore(
      { winRate: 0.57, drawRate: 0.1, pickRate: 0.05 },
      BASE_CONFIG,
      12,
    );

    expect(sidelineScore).toBeGreaterThan(0);
    expect(mainlineScore).toBeGreaterThan(0);
    expect(sidelineScore).toBeGreaterThan(mainlineScore);
  });

  it('ranks the 60% mainline above the 5% sideline in solid mode', () => {
    const solidConfig: VenomConfig = { ...BASE_CONFIG, style: 'solid' };

    const mainlineScore = computeVenomScore(
      { winRate: 0.5, drawRate: 0.38, pickRate: 0.6 },
      solidConfig,
      0,
    );
    const sidelineScore = computeVenomScore(
      { winRate: 0.55, drawRate: 0.1, pickRate: 0.05 },
      solidConfig,
      20,
    );

    expect(mainlineScore).toBeGreaterThan(sidelineScore);
  });

  it('disqualifies moves that violate the Stockfish soundness gate (evalDrop > maxEvalDropCp)', () => {
    const dubiouslyTrappy = computeVenomScore(
      { winRate: 0.65, drawRate: 0.05, pickRate: 0.05 },
      BASE_CONFIG,
      85, // exceeds maxEvalDropCp = 35
    );
    const atThreshold = computeVenomScore(
      { winRate: 0.54, drawRate: 0.15, pickRate: 0.05 },
      BASE_CONFIG,
      35, // exactly at maxEvalDropCp = 35
    );

    expect(dubiouslyTrappy).toBeLessThan(0);
    expect(atThreshold).toBeGreaterThan(0);
  });
});

describe('autoBuildRepertoireBranch — opponent coverage, soundness filtering, and Cyborg top-3', () => {
  const START_NORM = normalizeFen(STANDARD_START_FEN);
  const AFTER_E4 = normalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
  const AFTER_E4_E5 = normalizeFen(
    'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
  );
  const AFTER_E4_C5 = normalizeFen(
    'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
  );
  const AFTER_E4_E6 = normalizeFen(
    'rnbqkbnr/pppp1ppp/4p3/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
  );

  it('filters unsound moves, picks the venomous sideline at user nodes, and covers opponent replies up to 90%', async () => {
    // Root position (White user):
    //  - e4: 60% mainline, drawish (48% W, 38% D) -> chosen here so we can test Black's responses,
    //        OR after 1.e4 e5 (ply 2, White user) we test sideline vs mainline!
    const responsesByFen: Record<string, LichessExplorerResponse> = {
      [START_NORM]: {
        white: 500,
        draws: 250,
        black: 250,
        moves: [
          // Make e4 the top move at ply 0
          { uci: 'e2e4', san: 'e4', white: 60, draws: 10, black: 30, evalLossCp: 0 },
        ],
      },
      [AFTER_E4]: {
        // Opponent node (Black): total = 1000 games
        //  - e5: 450 (45%) -> cum 45%
        //  - c5: 300 (30%) -> cum 75%
        //  - e6: 160 (16%) -> cum 91% (>= 90% cap reached!)
        //  - c6:  60 ( 6%) -> >= minOpponentFreq (5%), but skipped because 90% coverage already reached
        //  - d5:  30 ( 3%) -> < minOpponentFreq (5%), skipped
        white: 500,
        draws: 200,
        black: 300,
        moves: [
          { uci: 'e7e5', san: 'e5', white: 220, draws: 90, black: 140 },
          { uci: 'c7c5', san: 'c5', white: 150, draws: 60, black: 90 },
          { uci: 'e7e6', san: 'e6', white: 80, draws: 30, black: 50 },
          { uci: 'c7c6', san: 'c6', white: 30, draws: 15, black: 15 },
          { uci: 'd7d5', san: 'd5', white: 20, draws: 5, black: 5 },
        ],
      },
      [AFTER_E4_E5]: {
        // User node (White) at ply 2: total = 1000 games
        //  1) Nf3: 600 games (60% mainline), drawish: 288 W (48%), 228 D (38%), 84 B, evalLossCp: 0
        //  2) Bc4: 50 games (5% surprise band), high-win decisive: 30 W (60%), 4 D (8%), 16 B, evalLossCp: 10
        //  3) f4: 50 games (5% surprise band), higher win (64%), BUT unsound: evalLossCp: 90 (> 35 gate!)
        //  4) Nc3: 80 games (8% surprise band), solid win: 44 W (55%), 12 D (15%), 24 B, evalLossCp: 15
        white: 500,
        draws: 250,
        black: 250,
        moves: [
          { uci: 'g1f3', san: 'Nf3', white: 288, draws: 228, black: 84, evalLossCp: 0 },
          { uci: 'f1c4', san: 'Bc4', white: 30, draws: 4, black: 16, evalLossCp: 10 },
          { uci: 'f2f4', san: 'f4', white: 32, draws: 3, black: 15, evalLossCp: 90 },
          { uci: 'b1c3', san: 'Nc3', white: 44, draws: 12, black: 24, evalLossCp: 15 },
        ],
      },
      [AFTER_E4_C5]: {
        white: 150,
        draws: 60,
        black: 90,
        moves: [{ uci: 'g1f3', san: 'Nf3', white: 85, draws: 30, black: 35, evalLossCp: 0 }],
      },
      [AFTER_E4_E6]: {
        white: 80,
        draws: 30,
        black: 50,
        moves: [{ uci: 'd2d4', san: 'd4', white: 45, draws: 15, black: 20, evalLossCp: 0 }],
      },
    };

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const fenParam = url.searchParams.get('fen') ?? STANDARD_START_FEN;
      const key = normalizeFen(fenParam);
      const body = responsesByFen[key] ?? { white: 0, draws: 0, black: 0, moves: [] };
      return makeJsonResponse(body);
    });

    const queue = new LichessExplorerQueue({
      fetchFn: mockFetch as unknown as typeof fetch,
      cache: new DexieExplorerCache(`cache-tree-${Date.now()}`),
    });

    const result = await autoBuildRepertoireBranch({
      id: 'rep-venom',
      name: 'Venom White',
      color: 'w',
      config: { ...BASE_CONFIG, maxDepthPlies: 3 },
      queue,
    });

    // Opponent node after 1.e4 should include e5 (45%), c5 (30%), e6 (16%) -> 91% >= 90%, excluding c6 (6%) and d5 (3%)
    const afterE4Node = result.nodes[AFTER_E4]!;
    expect(afterE4Node).toBeDefined();
    expect(afterE4Node.edges.map((e) => e.san)).toEqual(['e5', 'c5', 'e6']);

    // User node after 1.e4 e5 should pick Bc4 (5% high-win sideline) over Nf3 (60% drawish mainline)
    // and disqualify f4 (evalLossCp = 90 > 35)
    const afterE5Node = result.nodes[AFTER_E4_E5]!;
    expect(afterE5Node).toBeDefined();
    expect(afterE5Node.edges).toHaveLength(1);
    expect(afterE5Node.edges[0]!.san).toBe('Bc4');
    expect(afterE5Node.card).toBeDefined();
  });

  it('returns the top 3 sound candidates in cyborg mode for interactive selection', async () => {
    const response: LichessExplorerResponse = {
      white: 500,
      draws: 250,
      black: 250,
      moves: [
        { uci: 'g1f3', san: 'Nf3', white: 288, draws: 228, black: 84, evalLossCp: 0 }, // 60% drawish mainline
        { uci: 'f1c4', san: 'Bc4', white: 30, draws: 4, black: 16, evalLossCp: 10 }, // 5% venomous #1
        { uci: 'b1c3', san: 'Nc3', white: 44, draws: 12, black: 24, evalLossCp: 15 }, // 8% venomous #2
        { uci: 'c2c3', san: 'c3', white: 14, draws: 20, black: 16, evalLossCp: 25 }, // 5% low-win #4
        { uci: 'f2f4', san: 'f4', white: 35, draws: 2, black: 13, evalLossCp: 120 }, // unsound -> filtered out
      ],
    };

    const queue = new LichessExplorerQueue({
      fetchFn: vi.fn(async () => makeJsonResponse(response)) as unknown as typeof fetch,
      cache: new DexieExplorerCache(`cache-cyborg-${Date.now()}`),
    });

    const result = await autoBuildRepertoireBranch({
      id: 'rep-cyborg',
      name: 'Cyborg Branch',
      color: 'w',
      fen: AFTER_E4_E5,
      config: BASE_CONFIG,
      mode: 'cyborg',
      queue,
    });

    expect(result.topCandidates).toHaveLength(3);
    expect(result.topCandidates.map((c) => c.san)).toEqual(['Bc4', 'Nc3', 'Nf3']);
    // Unsound move f4 must not appear in topCandidates
    expect(result.topCandidates.some((c) => c.san === 'f4')).toBe(false);

    // Also verify buildRepertoire and rankCandidates helpers
    const ranked = rankCandidates(result.topCandidates, BASE_CONFIG);
    expect(ranked.map((c) => c.san)).toEqual(['Bc4', 'Nc3', 'Nf3']);

    const fullRep = await buildRepertoire({
      id: 'rep-full',
      name: 'Full',
      color: 'w',
      rootFen: AFTER_E4_E5,
      config: { ...BASE_CONFIG, maxDepthPlies: 1 },
      queue,
    });
    expect(fullRep.nodes[AFTER_E4_E5]!.edges[0]!.san).toBe('Bc4');
  });
});

describe('Lichess Explorer HTTP 401 token auth & Stockfish + PersonalBook fallback', () => {
  it('attaches Authorization: Bearer <token> from localStorage and omits it when empty', async () => {
    const observedAuthHeaders: Array<string | undefined> = [];
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      observedAuthHeaders.push(headers['Authorization']);
      return makeJsonResponse({
        white: 100,
        draws: 20,
        black: 80,
        moves: [{ uci: 'e2e4', san: 'e4', white: 60, draws: 10, black: 30 }],
      });
    });

    const queue = new LichessExplorerQueue({
      fetchFn: mockFetch as unknown as typeof fetch,
      cache: new DexieExplorerCache(`cache-auth-${Date.now()}`),
    });

    setLichessToken('lip_secret_test_token');
    try {
      expect(localStorage.getItem(LICHESS_TOKEN_STORAGE_KEY)).toBe('lip_secret_test_token');
      await queue.enqueue({
        fen: STANDARD_START_FEN,
        ratings: [1800],
        speeds: ['blitz'],
      });
      setLichessToken('');
      await queue.enqueue({
        fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
        ratings: [1800],
        speeds: ['blitz'],
      });
    } finally {
      setLichessToken('');
    }

    expect(observedAuthHeaders).toEqual(['Bearer lip_secret_test_token', undefined]);
  });

  it('throws LichessAuthError on HTTP 401 and auto-falls back cleanly to Stockfish + PersonalBook', async () => {
    const queue = new LichessExplorerQueue({
      fetchFn: vi.fn(async () => new Response('Unauthorized', { status: 401 })) as unknown as typeof fetch,
      cache: new DexieExplorerCache(`cache-401-${Date.now()}`),
    });

    await expect(
      queue.enqueue({ fen: STANDARD_START_FEN, ratings: [1800], speeds: ['blitz'] }),
    ).rejects.toBeInstanceOf(LichessAuthError);

    // Seed a PersonalBook so fallback reflects real game frequencies + Stockfish evaluation
    const personal = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
    indexGamesBatch(
      [
        '[White "Hero"][Black "Villain"][Result "1-0"]\n1. d4 d5 2. c4 e6 1-0',
        '[White "Hero"][Black "Villain"][Result "1-0"]\n1. d4 d5 2. c4 e6 1-0',
      ],
      personal,
    );

    const onAuthFallback = vi.fn();
    const res = await autoBuildRepertoireBranch({
      id: 'rep-fallback',
      name: 'Offline Fallback Rep',
      color: 'w',
      config: { ...BASE_CONFIG, maxDepthPlies: 2 },
      personalBook: personal,
      queue,
      onAuthFallback,
    });

    expect(res.usedFallback).toBe(true);
    expect(onAuthFallback).toHaveBeenCalledTimes(1);
    const rootNode = res.nodes[normalizeFen(STANDARD_START_FEN)];
    expect(rootNode).toBeDefined();
    expect(rootNode!.edges.length).toBeGreaterThan(0);
    expect(res.topCandidates.length).toBeGreaterThan(0);
  });
});
