import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
  DexieExplorerCache,
  LICHESS_TOKEN_STORAGE_KEY,
  LichessAuthError,
  LichessExplorerQueue,
  autoBuildRepertoireBranch,
  buildRepertoire,
  computeBayesianSmoothedWinRate,
  computeEffectiveMinGames,
  computeSampleConfidenceBonus,
  computeSurpriseBonus,
  computeVenomScore,
  computeWilsonLowerBound,
  detectOpeningStem,
  rankCandidates,
  rankUserNodeCandidates,
  scanRepertoireGaps,
  setLichessToken,
} from '../../src/core/lichessAutoBuilder';
import { createEmptyPersonalBook, indexGamesBatch } from '../../src/core/personalBookEngine';
import type { LichessExplorerResponse } from '../../src/core/lichessAutoBuilder';
import { compilePgnToRepertoire, normalizeFen, STANDARD_START_FEN } from '../../src/core/pgnCompiler';
import type { NormalizedFen, VenomConfig } from '../../src/core/types';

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
        white: 50000,
        draws: 25000,
        black: 25000,
        moves: [
          // Make e4 the top move at ply 0 (10,000 games)
          { uci: 'e2e4', san: 'e4', white: 6000, draws: 1000, black: 3000, evalLossCp: 0 },
        ],
      },
      [AFTER_E4]: {
        // Opponent node (Black): total = 100,000 games
        //  - e5: 45,000 (45%) -> cum 45%
        //  - c5: 30,000 (30%) -> cum 75%
        //  - e6: 16,000 (16%) -> cum 91% (>= 90% cap reached!)
        //  - c6:  6,000 ( 6%) -> >= minOpponentFreq (5%), but skipped because 90% coverage already reached
        //  - d5:  3,000 ( 3%) -> < minOpponentFreq (5%), skipped
        white: 50000,
        draws: 20000,
        black: 30000,
        moves: [
          { uci: 'e7e5', san: 'e5', white: 22000, draws: 9000, black: 14000 },
          { uci: 'c7c5', san: 'c5', white: 15000, draws: 6000, black: 9000 },
          { uci: 'e7e6', san: 'e6', white: 8000, draws: 3000, black: 5000 },
          { uci: 'c7c6', san: 'c6', white: 3000, draws: 1500, black: 1500 },
          { uci: 'd7d5', san: 'd5', white: 2000, draws: 500, black: 500 },
        ],
      },
      [AFTER_E4_E5]: {
        // User node (White) at ply 2: total = 100,000 games
        //  1) Nf3: 60,000 games (60% mainline), drawish: 48% W, 38% D, evalLossCp: 0
        //  2) Bc4: 5,000 games (5% surprise band), high-win decisive: 60% W, 8% D, evalLossCp: 10
        //  3) f4: 5,000 games (5% surprise band), higher win (64%), BUT unsound: evalLossCp: 90 (> 35 gate!)
        //  4) Nc3: 8,000 games (8% surprise band), solid win: 55% W, 15% D, evalLossCp: 15
        white: 50000,
        draws: 25000,
        black: 25000,
        moves: [
          { uci: 'g1f3', san: 'Nf3', white: 28800, draws: 22800, black: 8400, evalLossCp: 0 },
          { uci: 'f1c4', san: 'Bc4', white: 3000, draws: 400, black: 1600, evalLossCp: 10 },
          { uci: 'f2f4', san: 'f4', white: 3200, draws: 300, black: 1500, evalLossCp: 90 },
          { uci: 'b1c3', san: 'Nc3', white: 4400, draws: 1200, black: 2400, evalLossCp: 15 },
        ],
      },
      [AFTER_E4_C5]: {
        white: 15000,
        draws: 6000,
        black: 9000,
        moves: [{ uci: 'g1f3', san: 'Nf3', white: 8500, draws: 3000, black: 3500, evalLossCp: 0 }],
      },
      [AFTER_E4_E6]: {
        white: 8000,
        draws: 3000,
        black: 5000,
        moves: [{ uci: 'd2d4', san: 'd4', white: 4500, draws: 1500, black: 2000, evalLossCp: 0 }],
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
      white: 50000,
      draws: 25000,
      black: 25000,
      moves: [
        { uci: 'g1f3', san: 'Nf3', white: 28800, draws: 22800, black: 8400, evalLossCp: 0 }, // 60% drawish mainline
        { uci: 'f1c4', san: 'Bc4', white: 3000, draws: 400, black: 1600, evalLossCp: 10 }, // 5% venomous #1
        { uci: 'b1c3', san: 'Nc3', white: 4400, draws: 1200, black: 2400, evalLossCp: 15 }, // 8% venomous #2
        { uci: 'c2c3', san: 'c3', white: 1400, draws: 2000, black: 1600, evalLossCp: 25 }, // 5% low-win #4
        { uci: 'f2f4', san: 'f4', white: 3500, draws: 200, black: 1300, evalLossCp: 120 }, // unsound -> filtered out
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

describe('Minimum Sample Size Gate, Bayesian/Wilson Win Rate & Opening Tabiya Anchor', () => {
  it('strictly rejects 1-game (100% win) and 50-game flukes when minCandidateGames = 1000, selecting a 2,500-game 57% line instead', async () => {
    const fen = normalizeFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2');
    const config: VenomConfig = {
      ...BASE_CONFIG,
      minCandidateGames: 1000,
    };

    // Direct computeVenomScore rejects low-sample moves (< 1000 games)
    expect(
      computeVenomScore(
        { winRate: 1.0, drawRate: 0, pickRate: 0.05, moveGames: 1, wins: 1, parentGames: 5000 },
        config,
        0,
      ),
    ).toBeLessThan(0);
    expect(
      computeVenomScore(
        { winRate: 0.9, drawRate: 0, pickRate: 0.05, moveGames: 50, wins: 45, parentGames: 5000 },
        config,
        0,
      ),
    ).toBeLessThan(0);

    // Statistical helper checks
    expect(computeBayesianSmoothedWinRate(1, 1)).toBeCloseTo(251 / 501, 4);
    expect(computeWilsonLowerBound(1, 1)).toBeLessThan(0.25);
    expect(computeSampleConfidenceBonus(10)).toBeLessThan(computeSampleConfidenceBonus(2500));
    expect(computeEffectiveMinGames(1000, 0)).toBe(1000);
    expect(computeEffectiveMinGames(1000, 1)).toBe(500);
    expect(computeEffectiveMinGames(1000, 4)).toBe(100);

    const response: LichessExplorerResponse = {
      white: 25_000,
      draws: 10_000,
      black: 15_000,
      moves: [
        // 1-game 100% win fluke -> MUST BE REJECTED
        { uci: 'a2a3', san: 'a3', white: 1, draws: 0, black: 0, evalLossCp: 5 },
        // 50-game 90% win fluke -> MUST BE REJECTED
        { uci: 'b2b3', san: 'b3', white: 45, draws: 0, black: 5, evalLossCp: 5 },
        // 2,500-game 57% win sound sideline (5% pickRate) -> MUST BE SELECTED
        { uci: 'f1c4', san: 'Bc4', white: 1425, draws: 250, black: 825, evalLossCp: 8 },
        // 30,000-game 48% drawish mainline
        { uci: 'g1f3', san: 'Nf3', white: 14400, draws: 11400, black: 4200, evalLossCp: 0 },
      ],
    };

    const ranked = await rankUserNodeCandidates(fen, 'w', response, config, undefined, undefined, 0);
    expect(ranked.map((r) => r.san)).not.toContain('a3');
    expect(ranked.map((r) => r.san)).not.toContain('b3');
    expect(ranked[0]!.san).toBe('Bc4');
    expect(ranked[0]!.gameCount).toBe(2500);
  });

  it('locks the Smith-Morra tabiya (1.e4 c5 2.d4 cxd4 3.c3 dxc3 4.Nxc3), never alters moves 1–4, and crawls only after 4.Nxc3', async () => {
    const smithMorraPgn =
      '[Event "Smith-Morra Gambit"]\n[Result "*"]\n\n1. e4 c5 2. d4 cxd4 3. c3 dxc3 4. Nxc3 Nc6 5. Nf3 *';
    const existingRep = compilePgnToRepertoire(smithMorraPgn, 'Smith-Morra Gambit', 'w', {
      id: 'seed-smith-morra-gambit',
    });

    const stem = detectOpeningStem(existingRep);
    expect(stem.defaultLockedPlyCount).toBe(7);
    expect(stem.formattedTabiyaLine).toBe('1.e4 c5 2.d4 cxd4 3.c3 dxc3 4.Nxc3');

    const rootNorm = normalizeFen(STANDARD_START_FEN);
    const after4Nxc3 = stem.tabiyaFen; // After 4.Nxc3 (Black to move)
    const after4Nxc3Nc6 = normalizeFen(
      'r1bqkbnr/pp1ppppp/2n5/8/4P3/2N5/PP3PPP/R1BQKBNR w KQkq - 0 5',
    );
    const after5Nf3 = normalizeFen(
      'r1bqkbnr/pp1ppppp/2n5/8/4P3/2N2N2/PP3PPP/R1BQKB1R b KQkq - 0 5',
    );
    const after5Bc4 = normalizeFen(
      'r1bqkbnr/pp1ppppp/2n5/8/2B1P3/2N5/PP3PPP/R1BQK1NR b KQkq - 0 5',
    );

    const queriedFens: NormalizedFen[] = [];
    const responses: Record<string, LichessExplorerResponse> = {
      [after4Nxc3]: {
        white: 22_000,
        draws: 8_000,
        black: 10_000,
        moves: [
          { uci: 'b8c6', san: 'Nc6', white: 22_000, draws: 8_000, black: 10_000 },
        ],
      },
      [after4Nxc3Nc6]: {
        white: 18_000,
        draws: 4_000,
        black: 10_000,
        moves: [
          // Uncommon high-win 5.Bc4 sideline (2,400 games, 60% W, 7.5% pickRate)
          { uci: 'f1c4', san: 'Bc4', white: 1440, draws: 160, black: 800, evalLossCp: 5 },
          // Mainline 5.Nf3 (24,000 games, 50% W, 75% pickRate)
          { uci: 'g1f3', san: 'Nf3', white: 12000, draws: 4800, black: 7200, evalLossCp: 0 },
        ],
      },
      [after5Nf3]: { white: 0, draws: 0, black: 0, moves: [] },
      [after5Bc4]: { white: 0, draws: 0, black: 0, moves: [] },
    };

    const queue = new LichessExplorerQueue({
      cache: new DexieExplorerCache(`cache-tabiya-${Date.now()}`),
      fetchFn: vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        const fenKey = normalizeFen(url.searchParams.get('fen') ?? STANDARD_START_FEN);
        queriedFens.push(fenKey);
        return makeJsonResponse(responses[fenKey] ?? { white: 0, draws: 0, black: 0, moves: [] });
      }) as unknown as typeof fetch,
    });

    const result = await autoBuildRepertoireBranch({
      color: 'w',
      repertoire: existingRep,
      anchorMode: 'tabiya',
      config: { ...BASE_CONFIG, maxDepthPlies: 2, minCandidateGames: 1000 },
      queue,
    });

    // Must NEVER query Move 1 (startpos) or any move prior to 4.Nxc3
    expect(queriedFens).not.toContain(rootNorm);
    for (const preStep of stem.fullTrail.slice(0, stem.defaultLockedPlyCount)) {
      expect(queriedFens).not.toContain(preStep.fenBefore);
    }
    expect(queriedFens[0]).toBe(after4Nxc3);

    // Moves 1..4 remain locked & intact
    expect(result.repertoire.nodes[rootNorm]!.edges.map((e) => e.san)).toEqual(['e4']);

    // Continuation after 4.Nxc3 ...Nc6 includes the venomous continuation
    const postStemUserNode = result.repertoire.nodes[after4Nxc3Nc6]!;
    expect(postStemUserNode.edges.some((e) => e.san === 'Bc4')).toBe(true);
  });

  it('scans uncovered opponent replies after the tabiya in scanRepertoireGaps (Mode C)', async () => {
    const smithMorraPgn =
      '[Event "Smith-Morra Gambit"]\n[Result "*"]\n\n1. e4 c5 2. d4 cxd4 3. c3 dxc3 4. Nxc3 Nc6 5. Nf3 *';
    const existingRep = compilePgnToRepertoire(smithMorraPgn, 'Smith-Morra Gambit', 'w', {
      id: 'seed-smith-morra-gambit',
    });
    const stem = detectOpeningStem(existingRep);
    const after4Nxc3 = stem.tabiyaFen;
    const after4Nxc3E6 = normalizeFen(
      'rnbqkbnr/pp1p1ppp/4p3/8/4P3/2N5/PP3PPP/R1BQKBNR w KQkq - 0 5',
    );
    const after5Nf3 = normalizeFen(
      'rnbqkbnr/pp1p1ppp/4p3/8/4P3/2N2N2/PP3PPP/R1BQKB1R b KQkq - 0 5',
    );

    const queue = new LichessExplorerQueue({
      cache: new DexieExplorerCache(`cache-gaps-${Date.now()}`),
      fetchFn: vi.fn(async (input: RequestInfo | URL) => {
        const fenKey = normalizeFen(new URL(String(input)).searchParams.get('fen') ?? STANDARD_START_FEN);
        if (fenKey === after4Nxc3) {
          return makeJsonResponse({
            white: 15000,
            draws: 5000,
            black: 10000,
            moves: [
              { uci: 'b8c6', san: 'Nc6', white: 11000, draws: 3500, black: 7500 },
              // Uncovered 4...e6 (8,000 games = 26.7% > 5% threshold)
              { uci: 'e7e6', san: 'e6', white: 4000, draws: 1500, black: 2500 },
            ],
          });
        }
        if (fenKey === after4Nxc3E6) {
          return makeJsonResponse({
            white: 4500,
            draws: 1200,
            black: 2300,
            moves: [
              { uci: 'g1f3', san: 'Nf3', white: 2800, draws: 700, black: 1500, evalLossCp: 0 },
              { uci: 'f1c4', san: 'Bc4', white: 1700, draws: 500, black: 800, evalLossCp: 5 },
            ],
          });
        }
        if (fenKey === after5Nf3) {
          return makeJsonResponse({ white: 0, draws: 0, black: 0, moves: [] });
        }
        return makeJsonResponse({ white: 0, draws: 0, black: 0, moves: [] });
      }) as unknown as typeof fetch,
    });

    const gaps = await scanRepertoireGaps({
      repertoire: existingRep,
      config: { ...BASE_CONFIG, minCandidateGames: 1000, maxDepthPlies: 4 },
      anchorFen: after4Nxc3,
      queue,
    });

    expect(gaps.length).toBeGreaterThanOrEqual(1);
    const e6Gap = gaps.find((g) => g.opponentMoveSan === 'e6');
    expect(e6Gap).toBeDefined();
    expect(e6Gap!.opponentMoveGames).toBe(8000);
    expect(e6Gap!.recommendedReply).toBeDefined();
  });
});
