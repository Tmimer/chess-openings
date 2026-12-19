/**
 * Lichess Explorer rate-limited queue & Venom Score auto-builder.
 *
 * Invariants (GEMINI.md):
 *  - #1: 4-field normalized FEN keys (`toNormalizedFen` / `normalizeFen`) so transpositions merge.
 *  - #2: Serialized single-concurrency queue for `https://explorer.lichess.ovh/lichess` (and `/masters`)
 *        with local memory / IndexedDB caching and automatic 60-second backoff on HTTP 429.
 *  - #3: Venom Score combining target-bracket win rate, decisiveness (`1 - drawRate`), a surprise
 *        bonus peaking in `[minSurpriseFreq, maxSurpriseFreq]` (1.5%..15%), and a Stockfish
 *        soundness gate (`evalDropCp <= maxEvalDropCp`).
 */
import { Chess } from 'chess.js';
import Dexie from 'dexie';
import { createEmptyCard } from 'ts-fsrs';
import { askBackend, readStoredApiBaseUrl } from './backendProxy';
import { synthesizeFallbackExplorerResponse } from './explorerFallback';
import {
  buildLichessAuthHeaders,
  getLichessToken,
  isLichessAuthError,
  LichessAuthError,
  LICHESS_OAUTH_CREATE_URL,
  LICHESS_TOKEN_STORAGE_KEY,
  setLichessToken,
} from './lichessToken';
import { evalLossBetween } from './evalMath';
import { LichessRateLimitError, LichessRequestGate, LICHESS_COOLDOWN_MS, sharedLichessGate } from './lichessGate';
import { computeSharpnessAndCliff } from './personalBookEngine';
import { normalizeFen, STANDARD_START_FEN } from './pgnCompiler';
import { fromFsrsCard, toNormalizedFen } from './types';
import type {
  Color,
  DetectedOpeningStem,
  NormalizedFen,
  OpeningStemPly,
  PersonalBook,
  PersonalMoveStat,
  Repertoire,
  RepertoireEdge,
  RepertoireGap,
  RepertoireNode,
  SearchAnchorMode,
  VenomConfig,
} from './types';

export {
  buildLichessAuthHeaders,
  computeSharpnessAndCliff,
  getLichessToken,
  isLichessAuthError,
  LichessAuthError,
  LICHESS_OAUTH_CREATE_URL,
  LICHESS_TOKEN_STORAGE_KEY,
  setLichessToken,
};

/* -------------------------------------------------------------------------- */
/* Constants & Explorer API shapes                                            */
/* -------------------------------------------------------------------------- */

export const LICHESS_EXPLORER_URL = 'https://explorer.lichess.ovh/lichess';
export const MASTERS_EXPLORER_URL = 'https://explorer.lichess.ovh/masters';
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = LICHESS_COOLDOWN_MS;
export const OPPONENT_CUMULATIVE_COVERAGE_CAP = 0.9;
/** Sample floor used when a config doesn't set `minCandidateGames` (CONTRACTS.md Section 2.4). */
export const FALLBACK_MIN_CANDIDATE_GAMES = 500;
/** Value the builder UI starts with. */
export const DEFAULT_MIN_CANDIDATE_GAMES = 1000;
/** Choices in the builder UI. 250 is below the recommended range, for rarely played openings. */
export const MIN_CANDIDATE_GAMES_PRESETS = [250, 500, 1000, 2500, 5000] as const;

/** Raw move entry returned by `https://explorer.lichess.ovh/lichess` or `/masters`. */
export interface LichessExplorerMove {
  uci: string;
  san: string;
  white: number;
  draws: number;
  black: number;
  averageRating?: number;
  /** Optional pre-computed centipawn loss from Stockfish for this candidate. */
  evalLossCp?: number;
  /** Optional Stockfish evaluation in centipawns (White's perspective). */
  evalCp?: number;
  /** Optional Stockfish MultiPV 3 evaluations (centipawns) after this move. */
  multiPvEvalsCp?: number[];
}

/** Engine data for one candidate move, as produced by a Stockfish candidate evaluator. */
export interface CandidateEngineEval {
  /** Centipawns lost vs. the engine's best move, from the mover's perspective (`>= 0`). */
  evalLossCp?: number;
  /** Evaluation after the move in centipawns, White's perspective. */
  evalCp?: number;
  /**
   * Raw MultiPV scores of the position after the move (side to move = opponent), best first.
   * Only the gaps between lines matter for the Opponent Fragility Cliff.
   */
  multiPvEvalsCp?: number[];
}

/** Stockfish hook used while ranking user candidate moves. */
export type CandidateMoveEvaluator = (
  fen: NormalizedFen,
  uci: string,
  move: LichessExplorerMove,
  context?: { signal?: AbortSignal },
) => Promise<number | CandidateEngineEval | undefined> | number | CandidateEngineEval | undefined;

/** Normalize a {@link CandidateMoveEvaluator} result to a {@link CandidateEngineEval}. */
export function toCandidateEngineEval(
  result: number | CandidateEngineEval | undefined,
): CandidateEngineEval | undefined {
  if (result === undefined) return undefined;
  return typeof result === 'number' ? { evalLossCp: result } : result;
}

/** Raw position response returned by the Lichess Opening Explorer. */
export interface LichessExplorerResponse {
  white: number;
  draws: number;
  black: number;
  moves: LichessExplorerMove[];
  /**
   * Made up locally because Lichess was not available: the game counts only express the engine's order of
   * preference. They may be used for ranking, but must not be shown or stored as statistics.
   */
  estimated?: boolean;
}

/** Pluggable cache hook for Lichess Explorer responses (memory and/or IndexedDB). */
export interface ExplorerCacheAdapter {
  get(key: string): Promise<LichessExplorerResponse | undefined> | LichessExplorerResponse | undefined;
  set(key: string, value: LichessExplorerResponse): Promise<void> | void;
  clear?(): Promise<void> | void;
}

interface CachedExplorerRow {
  key: string;
  response: LichessExplorerResponse;
  cachedAt: number;
}

/**
 * Two-tier cache backed by an in-memory `Map` plus a Dexie IndexedDB table.
 * Gracefully falls back to the in-memory `Map` if IndexedDB is unavailable or fails.
 */
export class DexieExplorerCache implements ExplorerCacheAdapter {
  private readonly memory = new Map<string, LichessExplorerResponse>();
  private db: Dexie | null = null;
  private readonly dbName: string;

  constructor(dbName = 'venomrep-lichess-cache') {
    this.dbName = dbName;
  }

  private getTable(): Dexie.Table<CachedExplorerRow, string> | null {
    if (typeof globalThis.indexedDB === 'undefined') return null;
    if (!this.db) {
      const db = new Dexie(this.dbName);
      db.version(1).stores({
        explorerCache: 'key, cachedAt',
      });
      this.db = db;
    }
    return this.db.table<CachedExplorerRow, string>('explorerCache');
  }

  async get(key: string): Promise<LichessExplorerResponse | undefined> {
    const inMem = this.memory.get(key);
    if (inMem !== undefined) return inMem;
    const table = this.getTable();
    if (!table) return undefined;
    try {
      const row = await table.get(key);
      if (row) {
        this.memory.set(key, row.response);
        return row.response;
      }
    } catch {
      // Ignore IndexedDB errors and rely on in-memory cache.
    }
    return undefined;
  }

  async set(key: string, value: LichessExplorerResponse): Promise<void> {
    this.memory.set(key, value);
    const table = this.getTable();
    if (!table) return;
    try {
      await table.put({ key, response: value, cachedAt: Date.now() });
    } catch {
      // Ignore IndexedDB errors.
    }
  }

  async clear(): Promise<void> {
    this.memory.clear();
    const table = this.getTable();
    if (!table) return;
    try {
      await table.clear();
    } catch {
      // Ignore IndexedDB errors.
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Part 1.1: Serialized Single-Concurrency Request Queue                      */
/* -------------------------------------------------------------------------- */

export interface LichessExplorerQueueOptions {
  /** Custom `fetch` implementation (defaults to `globalThis.fetch`). */
  fetchFn?: typeof fetch;
  /** Custom delay function (defaults to `setTimeout`), injected in tests to verify 60s backoff. */
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Custom cache hook (defaults to a `DexieExplorerCache` instance). */
  cache?: ExplorerCacheAdapter;
  /** Backoff duration in ms on HTTP 429. Defaults to `60_000` (60 seconds). */
  backoffMs?: number;
  /** Base endpoint URL. Defaults to `https://explorer.lichess.ovh/lichess`. */
  baseUrl?: string;
  /** Maximum retries on HTTP 429 before throwing. Defaults to `3`. */
  maxRetries?: number;
  /** Explicit Lichess API token or getter (falls back to `localStorage['venomrep_lichess_token']` / `VITE_LICHESS_TOKEN`). */
  token?: string | (() => string | undefined);
  /** Optional Storage override for reading `venomrep_lichess_token`. */
  storage?: Pick<Storage, 'getItem'> | null;
  /**
   * Gate that keeps Lichess calls one at a time. Pass {@link sharedLichessGate} to take turns with study
   * downloads and the game export, as {@link defaultExplorerQueue} does. Default: a private one.
   */
  gate?: LichessRequestGate;
  /**
   * Ask our own backend first: returns its origin (`''` = same origin). It adds the server's
   * `LICHESS_API_TOKEN` and shares one queue and cooldown with study downloads. Without a backend the request
   * goes to Lichess directly. Default: never ask a backend.
   */
  backendUrl?: () => string;
}

/** After finding no backend, wait this long before looking for one again. */
const BACKEND_RECHECK_MS = 5 * 60_000;

export interface ExplorerQueryParams {
  fen: string;
  ratings?: number[];
  speeds?: Array<'bullet' | 'blitz' | 'rapid' | 'classical'>;
  endpoint?: 'lichess' | 'masters';
  moves?: number;
  topGames?: number;
  recentGames?: number;
  signal?: AbortSignal;
  /** Optional per-request Lichess API token override. */
  token?: string;
}

/** Build a deterministic cache key and URL for a Lichess Explorer query. */
export function buildExplorerRequestUrl(
  params: ExplorerQueryParams,
  baseUrl = LICHESS_EXPLORER_URL,
): { url: string; cacheKey: string } {
  const endpointUrl =
    params.endpoint === 'masters' && baseUrl === LICHESS_EXPLORER_URL
      ? MASTERS_EXPLORER_URL
      : baseUrl;
  const normFen = toNormalizedFen(params.fen);
  const fullFen = `${normFen} 0 1`;

  const search = new URLSearchParams();
  search.set('fen', fullFen);

  const ratings = params.ratings ? [...params.ratings].sort((a, b) => a - b) : [];
  const speeds = params.speeds ? [...params.speeds].sort() : [];

  if (params.endpoint !== 'masters') {
    if (ratings.length > 0) search.set('ratings', ratings.join(','));
    if (speeds.length > 0) search.set('speeds', speeds.join(','));
    search.set('recentGames', String(params.recentGames ?? 0));
  }
  search.set('topGames', String(params.topGames ?? 0));
  if (params.moves !== undefined) {
    search.set('moves', String(params.moves));
  }

  const url = `${endpointUrl}?${search.toString()}`;
  // An answer limited to a few moves must not be served to a caller that asked for more.
  const movesKey = params.moves !== undefined ? `|m:${params.moves}` : '';
  const cacheKey = `${endpointUrl}|${normFen}|r:${ratings.join(',')}|s:${speeds.join(',')}${movesKey}`;
  return { url, cacheKey };
}

/**
 * Serialized single-concurrency request queue for `https://explorer.lichess.ovh/lichess`
 * and `/masters`.
 *
 * Guarantees:
 *  1. At most 1 request is in flight at any moment (FIFO serialization), across everything that shares
 *     the same {@link LichessRequestGate}.
 *  2. Local memory + IndexedDB cache is checked prior to network fetch. Cached answers don't wait in line.
 *  3. HTTP 429 triggers an automatic 60-second backoff while holding the queue lock
 *     before retrying the request. The cooldown also applies to whoever is next if this request gives up.
 */
export class LichessExplorerQueue {
  private readonly fetchFn: typeof fetch;
  private readonly cache: ExplorerCacheAdapter;
  private readonly gate: LichessRequestGate;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly tokenOrGetter?: string | (() => string | undefined);
  private readonly storage?: Pick<Storage, 'getItem'> | null;
  private readonly backendUrl?: () => string;
  private noBackend: { url: string; until: number } | null = null;
  private backendNeedsToken = false;

  constructor(options: LichessExplorerQueueOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((...args) => globalThis.fetch(...args));
    this.cache = options.cache ?? new DexieExplorerCache();
    this.gate =
      options.gate ??
      new LichessRequestGate({
        cooldownMs: options.backoffMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS,
        ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
      });
    this.baseUrl = options.baseUrl ?? LICHESS_EXPLORER_URL;
    this.maxRetries = options.maxRetries ?? 3;
    this.tokenOrGetter = options.token;
    this.storage = options.storage;
    this.backendUrl = options.backendUrl;
  }

  /** The backend's answer, or `null` if the request has to go to Lichess directly. */
  private async viaBackend(
    params: ExplorerQueryParams,
    directUrl: string,
    token: string | undefined,
  ): Promise<Response | null> {
    if (!this.backendUrl) return null;
    const url = this.backendUrl();
    if (this.noBackend?.url === url && Date.now() < this.noBackend.until) return null;

    const answer = await askBackend(`/api/lichess/explorer/${params.endpoint ?? 'lichess'}${new URL(directUrl).search}`, {
      baseUrl: url,
      fetchFn: this.fetchFn,
      token,
      tokenKnownToBeNeeded: this.backendNeedsToken,
      signal: params.signal,
    });
    const usable = answer !== null && (!answer.ok || Array.isArray(answer.body.moves));
    this.noBackend = usable ? null : { url, until: Date.now() + BACKEND_RECHECK_MS };
    if (!usable || answer.status >= 500) return null; // none, or it can't reach Lichess itself
    this.backendNeedsToken = answer.neededToken;
    const retryAfter = answer.headers.get('Retry-After');
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: retryAfter ? { 'Retry-After': retryAfter } : {},
    });
  }

  /** Number of currently active in-flight network tasks (0 or 1). */
  get inFlightCount(): number {
    return this.gate.inFlightCount;
  }

  /** Peak concurrency observed over the lifetime of this queue (always <= 1). */
  get peakConcurrency(): number {
    return this.gate.peakConcurrency;
  }

  /** Access the underlying cache adapter. */
  getCache(): ExplorerCacheAdapter {
    return this.cache;
  }

  /** Enqueue a Lichess Explorer query through the single-concurrency pipeline. */
  enqueue(params: ExplorerQueryParams): Promise<LichessExplorerResponse> {
    const { url, cacheKey } = buildExplorerRequestUrl(params, this.baseUrl);
    const cached = Promise.resolve(this.cache.get(cacheKey)).catch(() => undefined);

    // Take the place in line now, so requests go out in call order however long each cache lookup takes.
    const queued = this.gate.run(async (): Promise<LichessExplorerResponse> => {
      if (params.signal?.aborted) {
        throw params.signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
      // Look again: an identical request may have filled the cache while this one waited.
      const hit = (await cached) ?? (await this.cache.get(cacheKey));
      if (hit !== undefined) return hit;

      const explicitToken =
        params.token ??
        (typeof this.tokenOrGetter === 'function' ? this.tokenOrGetter() : this.tokenOrGetter);
      const headers = buildLichessAuthHeaders(explicitToken, this.storage, { Accept: 'application/json' });
      let response: Response;
      try {
        const token = getLichessToken(explicitToken, this.storage);
        const fetchFn: typeof fetch = async (input, init) =>
          (await this.viaBackend(params, url, token)) ?? this.fetchFn(input, init);
        response = await this.gate.fetchNow(
          url,
          { method: 'GET', headers },
          { fetchFn, signal: params.signal, maxRetries: this.maxRetries },
        );
      } catch (err) {
        if (!(err instanceof LichessRateLimitError)) throw err;
        throw new LichessRateLimitError(
          err.retryAfterMs,
          `Lichess Explorer HTTP 429 rate limit exceeded after ${this.maxRetries} retries`,
        );
      }
      if (response.status === 401) {
        throw new LichessAuthError('Lichess Explorer HTTP 401: personal API token is missing or invalid.');
      }
      if (!response.ok) {
        throw new Error(`Lichess Explorer request failed with status ${response.status}`);
      }

      const data = (await response.json()) as LichessExplorerResponse;
      const normalizedData: LichessExplorerResponse = {
        white: data.white ?? 0,
        draws: data.draws ?? 0,
        black: data.black ?? 0,
        moves: Array.isArray(data.moves) ? data.moves : [],
      };
      await this.cache.set(cacheKey, normalizedData);
      return normalizedData;
    }, params.signal);
    queued.catch(() => undefined); // reported through the returned promise, unless the cache answers first

    return cached.then((hit) => (hit !== undefined && !params.signal?.aborted ? hit : queued));
  }
}

/** Shared singleton queue used when no custom queue is passed. */
export const defaultExplorerQueue = new LichessExplorerQueue({
  gate: sharedLichessGate,
  backendUrl: readStoredApiBaseUrl,
});

/* -------------------------------------------------------------------------- */
/* Part 1.2: Venom Score Calculation                                          */
/* -------------------------------------------------------------------------- */

/** Candidate-move statistics from the Lichess explorer (inputs to the Venom Score). */
export interface VenomScoreInput {
  /** Win rate (0..1) for the repertoire owner in the target rating bracket. */
  winRate: number;
  /** Draw rate (0..1) in the target rating bracket. */
  drawRate: number;
  /** Fraction (0..1) of games in which this move was chosen. */
  pickRate?: number;
  /** Alias for `pickRate` (0..1) supported for convenience in callers/tests. */
  frequency?: number;
  /** Centipawns lost vs. the engine's best move (Stockfish soundness gate). */
  evalLossCp?: number;
  /** Total Lichess games recorded for this candidate move (`white + draws + black`). */
  moveGames?: number;
  /** Alias for `moveGames`. */
  gameCount?: number;
  /** Explicit number of wins for the repertoire owner in this candidate move. */
  wins?: number;
  /** Total games in the parent position (`white + draws + black`). */
  parentGames?: number;
  /** Depth (in plies) below the search anchor for sample-size floor scaling. */
  depthFromAnchor?: number;
  /** Optional Stockfish MultiPV 3 evaluations after the candidate move for Anti-Dry Cliff scoring. */
  multiPvEvalsCp?: number[];
  /** Optional position FEN after the candidate move for pawn symmetry / tension analysis. */
  fen?: string;
  /** Optional pre-computed sharpness index (0..100). */
  sharpnessIndex?: number;
  /** Optional pre-computed opponent fragility cliff (cp). */
  opponentCliffCp?: number;
  /** Optional pre-computed dry-position flag. */
  isDry?: boolean;
  /** Optional personal move statistics to bias recommendations away from leaks/dry habits. */
  personalMoveStat?: PersonalMoveStat;
}

function clamp01(value: number): number {
  if (Number.isNaN(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Games a candidate move needs before it is considered at all. This is a hard floor (CONTRACTS.md Section 2.4):
 * it does not get lower with depth. Rare lines simply end earlier instead of being decided by 100 games.
 * The depth parameter is only kept for existing callers.
 */
export function computeEffectiveMinGames(
  minCandidateGames = FALLBACK_MIN_CANDIDATE_GAMES,
  _depthFromAnchor = 0,
): number {
  return Math.max(0, Math.round(minCandidateGames));
}

/**
 * Bayesian prior-smoothed win rate using `k = 500` virtual games at a `0.50` prior:
 * `smoothedWinRate = (wins + 250) / (moveGames + 500)`.
 */
export function computeBayesianSmoothedWinRate(
  wins: number,
  moveGames: number,
  priorGames = 500,
  priorWinRate = 0.5,
): number {
  const safeWins = Math.max(0, wins);
  const safeGames = Math.max(0, moveGames);
  if (safeGames + priorGames <= 0) return priorWinRate;
  return (safeWins + priorGames * priorWinRate) / (safeGames + priorGames);
}

/**
 * 95% Wilson Score Confidence Interval lower bound (`z = 1.96`).
 * Penalizes tiny sample sizes while converging to raw `wins / moveGames` at high game counts.
 */
export function computeWilsonLowerBound(
  wins: number,
  moveGames: number,
  z = 1.96,
): number {
  if (moveGames <= 0) return 0;
  const p = clamp01(wins / moveGames);
  const n = moveGames;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = p + z2 / (2 * n);
  const rad = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  return clamp01((center - rad) / denom);
}

/**
 * Sample-size-aware win rate shared by every Venom scorer (Auto-Builder, PersonalBook scans,
 * Personal Explorer table):
 * - `effectiveWinRate = 0.55 * Bayesian(k=500, 0.5) + 0.45 * Wilson 95% lower bound`,
 *   capped at `0.5` when the parent position itself has fewer than `2 * minReqGames` games.
 * - `sampleBonus` from {@link computeSampleConfidenceBonus} (callers scale scores by `0.8 + 0.2 * bonus`).
 */
export function computeGatedWinRate(params: {
  wins: number;
  moveGames: number;
  parentGames?: number;
  minReqGames: number;
}): { effectiveWinRate: number; sampleBonus: number } {
  const { wins, moveGames, parentGames, minReqGames } = params;
  const smoothed = computeBayesianSmoothedWinRate(wins, moveGames, 500, 0.5);
  const wilson = computeWilsonLowerBound(wins, moveGames, 1.96);
  let effectiveWinRate = 0.55 * smoothed + 0.45 * wilson;
  if (parentGames !== undefined && minReqGames > 0 && parentGames < minReqGames * 2) {
    effectiveWinRate = Math.min(effectiveWinRate, 0.5);
  }
  return { effectiveWinRate, sampleBonus: computeSampleConfidenceBonus(moveGames) };
}

/**
 * Sample confidence bonus in `[0, 1]`: `Math.min(1, Math.log10(moveGames) / 4)`.
 * Peaks at 1.0 for 10,000+ games and stays low for small samples.
 */
export function computeSampleConfidenceBonus(moveGames: number): number {
  if (!Number.isFinite(moveGames) || moveGames <= 1) return 0;
  return clamp01(Math.log10(moveGames) / 4);
}

/**
 * Compute the surprise bonus in `[0, 1]` for a move's pick frequency.
 * Peaks inside `[config.minSurpriseFreq, config.maxSurpriseFreq]` (default 1.5%..15%),
 * with maximum value near the sweet spot (~5%..8% frequency), and tapers outside the band.
 */
export function computeSurpriseBonus(pickRate: number, config: VenomConfig): number {
  const freq = clamp01(pickRate);
  const minF = Math.max(0.0001, config.minSurpriseFreq);
  const maxF = Math.max(minF, config.maxSurpriseFreq);

  if (freq >= minF && freq <= maxF) {
    // Inside the target surprise band [1.5%, 15%]: high bonus (0.85..1.0), peaking near center.
    const mid = (minF + maxF) / 2;
    const halfSpan = Math.max(1e-6, (maxF - minF) / 2);
    const distFromMid = Math.abs(freq - mid) / halfSpan;
    return 1 - 0.15 * distFromMid;
  }

  if (freq < minF) {
    // Very rare sidelines (< 1.5%) get a partial bonus proportional to frequency.
    return 0.4 * (freq / minF);
  }

  // Above maxSurpriseFreq (> 15%): decays rapidly toward 0 as the move becomes a heavily-booked mainline.
  const decaySpan = Math.max(0.05, 0.35 - maxF);
  const excess = freq - maxF;
  return Math.max(0, 0.25 * (1 - excess / decaySpan));
}

/**
 * Compute the Venom Score for a candidate repertoire move (GEMINI.md invariant #3).
 *
 * - Combines target-bracket `winRate`, `decisiveness` (`1 - drawRate`), and a `surpriseBonus`
 *   that peaks when the move's pick frequency lies in `[config.minSurpriseFreq, config.maxSurpriseFreq]`.
 * - Enforces the Stockfish soundness gate: if `evalDropCp > config.maxEvalDropCp`, returns a
 *   heavily penalized negative score (`< 0`) to disqualify the move.
 *
 * @param moveStats Candidate move statistics (`winRate`, `drawRate`, `pickRate` / `frequency`, `evalLossCp`)
 * @param config Venom configuration parameters
 * @param stockfishEvalDropCp Optional explicit centipawn loss vs. Stockfish best move
 * @returns Numeric Venom Score (`> 0` for sound moves, `< 0` when disqualified by soundness gate)
 */
export function computeVenomScore(
  moveStats: VenomScoreInput,
  config: VenomConfig,
  stockfishEvalDropCp?: number,
): number {
  const evalDrop = Math.max(0, stockfishEvalDropCp ?? moveStats.evalLossCp ?? 0);
  if (evalDrop > config.maxEvalDropCp) {
    return -1000 - (evalDrop - config.maxEvalDropCp);
  }

  const rawWinRate = clamp01(moveStats.winRate);
  const drawRate = clamp01(moveStats.drawRate);
  const pickRate = clamp01(moveStats.pickRate ?? moveStats.frequency ?? 0);
  const decisiveness = clamp01(1 - drawRate);
  const surprise = computeSurpriseBonus(pickRate, config);

  const explicitGames = moveStats.moveGames ?? moveStats.gameCount;
  const minReqGames = computeEffectiveMinGames(
    config.minCandidateGames ?? FALLBACK_MIN_CANDIDATE_GAMES,
    moveStats.depthFromAnchor ?? 0,
  );

  if (explicitGames !== undefined && explicitGames < minReqGames) {
    return -2000 - (minReqGames - explicitGames);
  }

  const evalGames =
    explicitGames ?? Math.max(1000, Math.round((pickRate || 0.05) * 20_000));
  const { effectiveWinRate: winRate, sampleBonus } = computeGatedWinRate({
    wins: moveStats.wins ?? rawWinRate * evalGames,
    moveGames: evalGames,
    parentGames: explicitGames !== undefined ? moveStats.parentGames : undefined,
    minReqGames,
  });

  // Small soundness friction within the allowed window (0..maxEvalDropCp)
  const maxAllowed = Math.max(1, config.maxEvalDropCp);
  const soundnessRatio = 1 - 0.12 * (evalDrop / maxAllowed);

  let rawScore: number;
  switch (config.style) {
    case 'solid': {
      // Solid mode: prioritize non-loss rate (winRate + 0.5 * drawRate), mainline reliability (pickRate), and winRate.
      const nonLossRate = clamp01(winRate + 0.5 * drawRate);
      rawScore =
        100 * (0.5 * nonLossRate + 0.35 * pickRate + 0.15 * winRate) * soundnessRatio -
        0.15 * evalDrop;
      break;
    }
    case 'sharp': {
      // Sharp mode: prioritize decisive wins and moderate surprise.
      rawScore =
        100 *
          (0.45 * winRate +
            0.35 * (winRate * decisiveness) +
            0.2 * surprise * (0.5 + 0.5 * winRate)) *
          soundnessRatio;
      break;
    }
    case 'venomous':
    default: {
      // Venomous mode: maximize practical ambush value — high win-rate, high decisiveness, and peak surprise bonus.
      rawScore =
        100 *
          (0.4 * winRate +
            0.3 * (winRate * decisiveness) +
            0.3 * (surprise * winRate * decisiveness)) *
          soundnessRatio;
      break;
    }
  }

  // Reward battle-tested sample sizes so thousands-of-games lines outrank low-sample flukes
  rawScore *= 0.8 + 0.2 * sampleBonus;

  // Apply Anti-Dry Sharpness & Opponent Fragility Cliff adjustment when MultiPV or sharpness data is provided
  if (
    moveStats.multiPvEvalsCp !== undefined ||
    moveStats.sharpnessIndex !== undefined ||
    moveStats.opponentCliffCp !== undefined ||
    moveStats.isDry !== undefined
  ) {
    const computed =
      moveStats.multiPvEvalsCp !== undefined
        ? computeSharpnessAndCliff(
            moveStats.multiPvEvalsCp,
            drawRate,
            moveStats.fen ?? STANDARD_START_FEN,
          )
        : undefined;
    const sharpness = moveStats.sharpnessIndex ?? computed?.sharpnessIndex ?? 50;
    const cliffCp = moveStats.opponentCliffCp ?? computed?.opponentCliffCp ?? 0;
    const isDry = moveStats.isDry ?? computed?.isDry ?? false;

    // The weight scales the sharpness part only. Solid play ignores sharpness at the neutral weight of 1.
    const weight = (config.sharpnessWeight ?? 1) - (config.style === 'solid' ? 1 : 0);
    rawScore *= 1 + weight * (0.25 * clamp01(cliffCp / 120) + 0.15 * clamp01(sharpness / 100));
    if (config.style !== 'solid' && isDry) {
      rawScore *= 0.55;
    }
  }

  // Apply Personal Book Bias when player history is provided
  if (moveStats.personalMoveStat && moveStats.personalMoveStat.games >= 3) {
    const pGames = moveStats.personalMoveStat.games;
    const pWinRate = moveStats.personalMoveStat.wins / pGames;
    const pDrawRate = moveStats.personalMoveStat.draws / pGames;
    if (pWinRate < 0.45 || (config.style !== 'solid' && pDrawRate > 0.45)) {
      // Penalize personal win-rate leaks and dry habits so fresh Venom upgrades rank higher
      rawScore *= 0.65;
    } else if (pWinRate >= 0.55) {
      rawScore *= 1.1;
    }
  }

  return Math.max(0.01, Number(rawScore.toFixed(4)));
}

/** Check whether a candidate move passes the Stockfish soundness gate. */
export function isSoundCandidate(
  evalDropCp: number | undefined,
  config: VenomConfig,
): boolean {
  return (evalDropCp ?? 0) <= config.maxEvalDropCp;
}

/* -------------------------------------------------------------------------- */
/* Part 1.3: Candidate Ranking & Repertoire Branch Auto-Builder               */
/* -------------------------------------------------------------------------- */

/** Rank candidate edges (best first) for a position under the given config. */
export function rankCandidates(
  candidates: RepertoireEdge[],
  config: VenomConfig,
): RepertoireEdge[] {
  const totalGames = candidates.reduce((acc, c) => acc + (c.gameCount ?? 0), 0);

  // Best known eval among candidates to derive relative evalDropCp if needed. `evalCp` is White's view; the
  // side to move after the candidate is the opponent of the player choosing it.
  const moverEval = (c: RepertoireEdge) =>
    c.evalCp === undefined ? undefined : c.nextFen.split(' ')[1] === 'w' ? -c.evalCp : c.evalCp;
  const evals = candidates.map(moverEval).filter((v): v is number => v !== undefined);
  const bestMoverEval = evals.length > 0 ? Math.max(...evals) : undefined;

  const scored = candidates.map((edge) => {
    const winRate = edge.winRate ?? 0.5;
    const drawRate = edge.drawRate ?? 0.2;
    const pickRate =
      totalGames > 0 && edge.gameCount !== undefined
        ? edge.gameCount / totalGames
        : 0.05;
    const evalAfter = moverEval(edge);
    const evalDrop =
      bestMoverEval !== undefined && evalAfter !== undefined ? evalLossBetween(bestMoverEval, evalAfter) : 0;
    const score =
      edge.venomScore !== undefined
        ? edge.venomScore
        : computeVenomScore(
            { winRate, drawRate, pickRate, evalLossCp: evalDrop, moveGames: edge.gameCount },
            config,
            evalDrop,
          );
    return {
      edge: { ...edge, venomScore: score },
      score,
    };
  });

  return scored
    .filter((item) => item.score >= 0)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.edge);
}

export interface AutoBuildBranchOptions {
  /** Repertoire ID (defaults to `repertoire?.id` or a fresh UUID). */
  id?: string;
  /** Repertoire name (defaults to `repertoire?.name` or `'Auto Repertoire'`). */
  name?: string;
  /** Color the user plays (`'w'` or `'b'`). */
  color: Color;
  /** Starting FEN for this branch (defaults to `repertoire?.rootFen` or standard start FEN). */
  fen?: string;
  /** Alias for `fen` matching `BuildRepertoireOptions`. */
  rootFen?: NormalizedFen;
  /** Existing repertoire to extend in place (a new copy is returned). */
  repertoire?: Repertoire;
  /** Search anchor strategy (`'tabiya'`, `'current-board'`, `'fill-gaps'`). */
  anchorMode?: SearchAnchorMode;
  /** Explicit anchor FEN to begin crawling from (without modifying moves before it). */
  anchorFen?: NormalizedFen;
  /** Locked stem plies prior to the anchor FEN that must be preserved untouched. */
  lockedStem?: OpeningStemPly[];
  /** Venom scoring and tree depth configuration. */
  config: VenomConfig;
  /**
   * `'auto'`: automatically commits the #1 ranked move at user nodes and crawls up to `config.maxDepthPlies`.
   * `'cyborg'`: evaluates the root user node and returns the top 3 candidates in `topCandidates` for interactive selection.
   */
  mode?: 'auto' | 'cyborg';
  /** Number of top candidate moves to return for Cyborg selection (defaults to `3`). */
  cyborgTopN?: number;
  /**
   * Optional Stockfish evaluation callback for a candidate move. Returns either the centipawn
   * loss (`>= 0`) vs. the engine's best move, or a {@link CandidateEngineEval} that also carries
   * the White-perspective `evalCp` and the MultiPV 3 scores after the move (Anti-Dry Cliff).
   */
  evaluateMoveDropCp?: CandidateMoveEvaluator;
  /** Optional PersonalBook to bias candidate ranking and opponent coverage using the player's own game history. */
  personalBook?: PersonalBook;
  /** Custom Lichess Explorer request queue (defaults to `defaultExplorerQueue`). */
  queue?: LichessExplorerQueue;
  /** Fall back to local Stockfish MultiPV 3 + PersonalBook if Explorer returns HTTP 401 (default true). */
  fallbackOnAuthError?: boolean;
  /** Invoked once if HTTP 401 triggers Stockfish + PersonalBook fallback. */
  onAuthFallback?: () => void;
  /** AbortSignal to cancel in-flight crawling. */
  signal?: AbortSignal;
  /** Progress callback invoked with the current node count as the DAG grows. */
  onProgress?: (nodeCount: number) => void;
  /** Timestamp for FSRS card creation (defaults to `new Date()`). */
  now?: Date;
}

export interface AutoBuildBranchResult {
  repertoire: Repertoire;
  rootFen: NormalizedFen;
  nodes: Record<NormalizedFen, RepertoireNode>;
  /** Top 3 ranked candidate edges at the branch's first user node (for interactive Cyborg selection). */
  topCandidates: RepertoireEdge[];
  /** True when Lichess returned HTTP 401 and local Stockfish + PersonalBook fallback was used. */
  usedFallback?: boolean;
  /** Uncovered opponent reply gaps found and filled when `anchorMode === 'fill-gaps'`. */
  gapsFound?: RepertoireGap[];
}

export interface BuildRepertoireOptions {
  id: string;
  name: string;
  color: Color;
  /** Defaults to the standard starting position. */
  rootFen?: NormalizedFen;
  config: VenomConfig;
  signal?: AbortSignal;
  /** Called as the tree grows with the current node count. */
  onProgress?: (nodeCount: number) => void;
  queue?: LichessExplorerQueue;
  evaluateMoveDropCp?: AutoBuildBranchOptions['evaluateMoveDropCp'];
}

function resolveMoveEdge(
  fenBefore: NormalizedFen,
  rawMove: LichessExplorerMove,
): { uci: string; san: string; nextFen: NormalizedFen } | null {
  const chess = new Chess(`${fenBefore} 0 1`);
  // Try SAN first, then UCI (from/to/promotion)
  let played = null;
  if (rawMove.san) {
    try {
      played = chess.move(rawMove.san);
    } catch {
      played = null;
    }
  }
  if (!played && rawMove.uci && rawMove.uci.length >= 4) {
    const from = rawMove.uci.slice(0, 2);
    const to = rawMove.uci.slice(2, 4);
    const promotion = rawMove.uci.slice(4, 5) || undefined;
    try {
      played = chess.move({ from, to, promotion });
    } catch {
      played = null;
    }
  }
  if (!played) return null;

  const uci = `${played.from}${played.to}${played.promotion ?? ''}`;
  const nextFen = normalizeFen(chess.fen());
  return { uci, san: played.san, nextFen };
}

/**
 * Select opponent replies at an opponent node:
 * - Includes replies with `pickRate >= config.minOpponentFreq`
 * - Sorted by frequency descending
 * - Stops once cumulative coverage reaches `OPPONENT_CUMULATIVE_COVERAGE_CAP` (90%).
 */
export function selectOpponentReplies(
  fenBefore: NormalizedFen,
  response: LichessExplorerResponse,
  config: VenomConfig,
): RepertoireEdge[] {
  const totalFromMoves = response.moves.reduce(
    (sum, m) => sum + (m.white ?? 0) + (m.draws ?? 0) + (m.black ?? 0),
    0,
  );
  const totalPositionGames = Math.max(
    totalFromMoves,
    (response.white ?? 0) + (response.draws ?? 0) + (response.black ?? 0),
  );
  if (totalPositionGames <= 0) return [];

  const turn: Color = fenBefore.split(' ')[1] === 'b' ? 'b' : 'w';

  const candidates = response.moves
    .map((m) => {
      const gameCount = (m.white ?? 0) + (m.draws ?? 0) + (m.black ?? 0);
      const freq = gameCount / totalPositionGames;
      return { raw: m, gameCount, freq };
    })
    .filter((item) => item.gameCount > 0 && item.freq >= config.minOpponentFreq)
    .sort((a, b) => b.freq - a.freq);

  const selected: RepertoireEdge[] = [];
  let cumulativeFreq = 0;

  for (const item of candidates) {
    if (cumulativeFreq >= OPPONENT_CUMULATIVE_COVERAGE_CAP - 1e-9) {
      break;
    }
    const resolved = resolveMoveEdge(fenBefore, item.raw);
    if (!resolved) continue;

    const wins = (turn === 'w' ? item.raw.white : item.raw.black) ?? 0;
    const winRate = wins / item.gameCount;
    const drawRate = (item.raw.draws ?? 0) / item.gameCount;

    selected.push({
      uci: resolved.uci,
      san: resolved.san,
      nextFen: resolved.nextFen,
      nags: [],
      annotations: { arrows: [], circles: [] },
      ...(response.estimated ? {} : { gameCount: item.gameCount, winRate, drawRate }),
      evalCp: item.raw.evalCp,
    });

    cumulativeFreq += item.freq;
  }

  return selected;
}

/**
 * Score and rank candidate user moves at a user node:
 * - Strictly discards candidate moves with fewer than `config.minCandidateGames` games.
 * - Filters out moves exceeding `config.maxEvalDropCp` (Stockfish soundness gate). If an evaluator is given but
 *   has no answer for a move, the move is unverified and left out as well.
 * - Ranks remaining moves by Bayesian/Wilson Venom Score (`'venomous'` / `'sharp'`) or `'solid'` weight.
 */
export async function rankUserNodeCandidates(
  fenBefore: NormalizedFen,
  userColor: Color,
  response: LichessExplorerResponse,
  config: VenomConfig,
  evaluateMoveDropCp?: AutoBuildBranchOptions['evaluateMoveDropCp'],
  personalBook?: PersonalBook,
  depthFromAnchor = 0,
  signal?: AbortSignal,
): Promise<RepertoireEdge[]> {
  const totalFromMoves = response.moves.reduce(
    (sum, m) => sum + (m.white ?? 0) + (m.draws ?? 0) + (m.black ?? 0),
    0,
  );
  const totalPositionGames = Math.max(
    totalFromMoves,
    (response.white ?? 0) + (response.draws ?? 0) + (response.black ?? 0),
  );
  if (totalPositionGames <= 0) return [];

  const minReqGames = computeEffectiveMinGames(
    config.minCandidateGames ?? FALLBACK_MIN_CANDIDATE_GAMES,
    depthFromAnchor,
  );

  const personalNode = personalBook?.nodes[fenBefore];
  const scoredEdges: RepertoireEdge[] = [];

  for (const raw of response.moves) {
    const gameCount = (raw.white ?? 0) + (raw.draws ?? 0) + (raw.black ?? 0);
    if (gameCount <= 0 || gameCount < minReqGames) continue;

    const resolved = resolveMoveEdge(fenBefore, raw);
    if (!resolved) continue;

    const wins = (userColor === 'w' ? raw.white : raw.black) ?? 0;
    const winRate = wins / gameCount;
    const drawRate = (raw.draws ?? 0) / gameCount;
    const pickRate = gameCount / totalPositionGames;

    const engine =
      evaluateMoveDropCp !== undefined
        ? toCandidateEngineEval(await evaluateMoveDropCp(fenBefore, resolved.uci, raw, { signal }))
        : undefined;
    // Write real engine data back onto the explorer move so later sharpness analysis of the
    // same response (e.g. Cyborg candidate cards) uses Stockfish MultiPV instead of heuristics.
    if (engine?.evalCp !== undefined) raw.evalCp = engine.evalCp;
    if (engine?.multiPvEvalsCp && engine.multiPvEvalsCp.length > 0) {
      raw.multiPvEvalsCp = engine.multiPvEvalsCp;
    }
    const knownLossCp = engine?.evalLossCp ?? raw.evalLossCp;
    if (evaluateMoveDropCp !== undefined && knownLossCp === undefined) continue;
    const evalLossCp = knownLossCp ?? 0;
    const personalMoveStat = personalNode?.playerMoves[resolved.uci];

    const venomScore = computeVenomScore(
      {
        winRate,
        drawRate,
        pickRate,
        evalLossCp,
        moveGames: gameCount,
        wins,
        parentGames: totalPositionGames,
        depthFromAnchor,
        multiPvEvalsCp: raw.multiPvEvalsCp,
        fen: resolved.nextFen,
        personalMoveStat,
      },
      config,
      evalLossCp,
    );

    // Soundness & sample-size gates: skip disqualified moves
    if (venomScore < 0) continue;

    const orig = resolved.uci.slice(0, 2);
    const dest = resolved.uci.slice(2, 4);

    scoredEdges.push({
      uci: resolved.uci,
      san: resolved.san,
      nextFen: resolved.nextFen,
      nags: [],
      annotations: {
        arrows: [{ orig, dest, brush: 'green' }],
        circles: [],
      },
      ...(response.estimated ? {} : { gameCount, winRate, drawRate }),
      venomScore,
      evalCp: raw.evalCp,
    });
  }

  scoredEdges.sort((a, b) => (b.venomScore ?? 0) - (a.venomScore ?? 0));
  return scoredEdges;
}

/* -------------------------------------------------------------------------- */
/* Opening Tabiya Detection, SAN Path Lookup, and Gap Scanner                */
/* -------------------------------------------------------------------------- */

interface CanonicalTabiyaSpec {
  id?: string;
  pattern: RegExp;
  moves: string[];
}

const CANONICAL_OPENING_TABIYAS: readonly CanonicalTabiyaSpec[] = [
  {
    id: 'seed-smith-morra-gambit',
    pattern: /smith[- ]?morra|\bmorra\b/i,
    moves: ['e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3'],
  },
  {
    id: 'seed-scotch-gambit',
    pattern: /scotch gambit/i,
    moves: ['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4', 'Bc4'],
  },
  {
    id: 'seed-sicilian-najdorf-dragon',
    pattern: /\bnajdorf\b/i,
    moves: ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6'],
  },
  {
    id: 'seed-kings-indian-defense',
    pattern: /king['’]?s indian|\bkid\b/i,
    moves: ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'Bg7', 'e4', 'd6'],
  },
  {
    pattern: /\bschlechter\b/i,
    moves: ['e4', 'e6', 'd4', 'd5', 'Bd3'],
  },
];

const MAX_STEM_TRAIL_PLIES = 16;

function formatPlyLabel(plyIndex: number, turn: Color, san: string, rootStartsBlack = false): string {
  const effectiveIndex = plyIndex + (rootStartsBlack ? 1 : 0);
  const moveNumber = Math.floor(effectiveIndex / 2) + 1;
  return turn === 'w' ? `${moveNumber}.${san}` : `${moveNumber}...${san}`;
}

/** Format an ordered list of stem plies into standard PGN move numbering (`1.e4 c5 2.d4 ...`). */
export function formatStemLine(plies: OpeningStemPly[]): string {
  if (plies.length === 0) return 'Starting position';
  const tokens: string[] = [];
  for (let i = 0; i < plies.length; i++) {
    const p = plies[i]!;
    if (p.turn === 'w') {
      tokens.push(p.label);
    } else if (i === 0) {
      tokens.push(p.label);
    } else {
      tokens.push(p.san);
    }
  }
  return tokens.join(' ');
}

function buildStemFromSanMoves(startFen: NormalizedFen, moves: string[]): OpeningStemPly[] {
  const chess = new Chess(`${startFen} 0 1`);
  const rootStartsBlack = chess.turn() === 'b';
  const trail: OpeningStemPly[] = [];

  for (let i = 0; i < moves.length; i++) {
    const fenBefore = normalizeFen(chess.fen());
    const turn: Color = chess.turn() === 'b' ? 'b' : 'w';
    let played;
    try {
      played = chess.move(moves[i]!);
    } catch {
      played = null;
    }
    if (!played) break;
    const fenAfter = normalizeFen(chess.fen());
    const uci = `${played.from}${played.to}${played.promotion ?? ''}`;
    trail.push({
      ply: i + 1,
      turn,
      uci,
      san: played.san,
      label: formatPlyLabel(i, turn, played.san, rootStartsBlack),
      fenBefore,
      fenAfter,
    });
  }
  return trail;
}

/**
 * The canonical stem from the repertoire's root, or `null` if the repertoire plays something else: an
 * "Anti-Najdorf" repertoire must not get the Najdorf moves forced into it.
 * A repertoire that stops somewhere along the stem (or is still empty) does match.
 */
function canonicalStemFor(repertoire: Repertoire, moves: string[]): OpeningStemPly[] | null {
  const trail = buildStemFromSanMoves(normalizeFen(STANDARD_START_FEN), moves);
  const start = trail.findIndex((step) => step.fenBefore === repertoire.rootFen);
  if (start < 0) return null;
  const fromRoot = start === 0 ? trail : buildStemFromSanMoves(repertoire.rootFen, moves.slice(start));
  for (const step of fromRoot) {
    const edges = repertoire.nodes[step.fenBefore]?.edges ?? [];
    if (edges.length === 0) break;
    if (!edges.some((e) => e.uci === step.uci)) return null;
  }
  return fromRoot;
}

/**
 * Detect the defining opening stem / tabiya for a repertoire.
 * Matches canonical tabiyas (Smith-Morra, Scotch Gambit, Najdorf, KID, French Schlechter) by name, as long as
 * the repertoire really follows them, or walks the repertoire's trunk from `rootFen`, returning both the full
 * walkable trail (so the user can `+`/`-` locked plies) and the default locked ply count.
 */
export function detectOpeningStem(
  repertoire?: Repertoire | null,
  fallbackRootFen?: string,
  nameHint?: string,
): DetectedOpeningStem {
  const rootFen = repertoire?.rootFen ?? normalizeFen(fallbackRootFen ?? STANDARD_START_FEN);
  const labelToMatch = `${repertoire?.id ?? ''} ${repertoire?.name ?? ''} ${nameHint ?? ''}`.trim();
  const spec = CANONICAL_OPENING_TABIYAS.find(
    (s) => (s.id && repertoire?.id === s.id) || s.pattern.test(labelToMatch),
  );
  const canonicalTrail = !spec
    ? null
    : repertoire
      ? canonicalStemFor(repertoire, spec.moves)
      : buildStemFromSanMoves(normalizeFen(STANDARD_START_FEN), spec.moves);
  const canonical = canonicalTrail !== null;

  const fullTrail: OpeningStemPly[] = [];
  const seenFens = new Set<NormalizedFen>();
  let cursorFen: NormalizedFen = rootFen;
  let defaultLockedPlyCount = 0;

  if (canonicalTrail) {
    for (const step of canonicalTrail) {
      seenFens.add(step.fenBefore);
      fullTrail.push(step);
      cursorFen = step.fenAfter;
    }
    defaultLockedPlyCount = canonicalTrail.length;
  }

  // Continue extending the trail along the repertoire's main trunk (edges[0]) up to MAX_STEM_TRAIL_PLIES
  const startBlack = rootFen.split(' ')[1] === 'b';
  let foundBranchPoint = false;
  while (repertoire && fullTrail.length < MAX_STEM_TRAIL_PLIES) {
    if (seenFens.has(cursorFen)) break;
    const node = repertoire.nodes[cursorFen];
    if (!node || node.edges.length === 0) break;

    if (!canonical && !foundBranchPoint) {
      if (node.edges.length === 1) {
        defaultLockedPlyCount = fullTrail.length + 1;
      } else {
        foundBranchPoint = true;
      }
    }

    const primaryEdge = node.edges[0]!;
    seenFens.add(cursorFen);
    const idx = fullTrail.length;
    fullTrail.push({
      ply: idx + 1,
      turn: node.turn,
      uci: primaryEdge.uci,
      san: primaryEdge.san,
      label: formatPlyLabel(idx, node.turn, primaryEdge.san, startBlack),
      fenBefore: cursorFen,
      fenAfter: primaryEdge.nextFen,
    });
    cursorFen = primaryEdge.nextFen;
  }

  if (!canonical && defaultLockedPlyCount === 0 && fullTrail.length > 0 && repertoire) {
    // Even if root already has alternatives, lock at least the mainline up to 1 ply if root has >0 moves?
    // Keep 0 when user hasn't committed a unique first move, unless a single trunk exists.
    const rootNode = repertoire.nodes[rootFen];
    if (rootNode && rootNode.edges.length === 1) {
      defaultLockedPlyCount = Math.min(fullTrail.length, 6);
    }
  }

  defaultLockedPlyCount = Math.min(defaultLockedPlyCount, fullTrail.length);
  const tabiyaFen =
    defaultLockedPlyCount > 0 ? fullTrail[defaultLockedPlyCount - 1]!.fenAfter : rootFen;

  return {
    rootFen,
    fullTrail,
    defaultLockedPlyCount,
    tabiyaFen,
    formattedTabiyaLine: formatStemLine(fullTrail.slice(0, defaultLockedPlyCount)),
  };
}

/**
 * Positions where the repertoire owner's recorded move must stay their only one, wherever a build starts and
 * however it gets there (another move order may lead right back into the opening): the root, and the owner's
 * moves in the stem. The stem is `lockedStem` if the user picked one, else the detected default.
 */
export function trunkPositions(
  repertoire: Repertoire | undefined | null,
  lockedStem?: OpeningStemPly[],
): Set<NormalizedFen> {
  const fens = new Set<NormalizedFen>();
  if (!repertoire) return fens;
  const detected = lockedStem ? null : detectOpeningStem(repertoire);
  const stem = lockedStem ?? detected!.fullTrail.slice(0, detected!.defaultLockedPlyCount);
  for (const fen of [repertoire.rootFen, ...stem.map((s) => s.fenBefore)]) {
    const node = repertoire.nodes[fen];
    if (node && node.turn === repertoire.color && node.edges.length > 0) fens.add(fen);
  }
  return fens;
}

/**
 * Find the shortest SAN/UCI move trail from `repertoire.rootFen` to `targetFen` via BFS.
 */
export function findSanPathToFen(
  repertoire: Repertoire | undefined | null,
  targetFen: NormalizedFen,
): OpeningStemPly[] {
  if (!repertoire) return [];
  const normTarget = toNormalizedFen(targetFen);
  if (normTarget === repertoire.rootFen) return [];

  const rootStartsBlack = repertoire.rootFen.split(' ')[1] === 'b';
  const visited = new Set<NormalizedFen>([repertoire.rootFen]);
  const bfsQueue: Array<{ fen: NormalizedFen; path: OpeningStemPly[] }> = [
    { fen: repertoire.rootFen, path: [] },
  ];

  while (bfsQueue.length > 0) {
    const current = bfsQueue.shift()!;
    const node = repertoire.nodes[current.fen];
    if (!node) continue;

    for (const edge of node.edges) {
      if (visited.has(edge.nextFen)) continue;
      const idx = current.path.length;
      const step: OpeningStemPly = {
        ply: idx + 1,
        turn: node.turn,
        uci: edge.uci,
        san: edge.san,
        label: formatPlyLabel(idx, node.turn, edge.san, rootStartsBlack),
        fenBefore: current.fen,
        fenAfter: edge.nextFen,
      };
      const nextPath = [...current.path, step];
      if (edge.nextFen === normTarget) {
        return nextPath;
      }
      visited.add(edge.nextFen);
      bfsQueue.push({ fen: edge.nextFen, path: nextPath });
    }
  }

  return [];
}

export interface ScanRepertoireGapsOptions {
  repertoire: Repertoire;
  config: VenomConfig;
  anchorFen?: NormalizedFen;
  queue?: LichessExplorerQueue;
  evaluateMoveDropCp?: AutoBuildBranchOptions['evaluateMoveDropCp'];
  personalBook?: PersonalBook;
  fallbackOnAuthError?: boolean;
  onAuthFallback?: () => void;
  signal?: AbortSignal;
  maxGaps?: number;
}

/**
 * Scan an existing repertoire from `anchorFen` onward for common opponent replies
 * (`pickRate >= config.minOpponentFreq` and `games >= effectiveMinGames`) that have no
 * reply recorded for the user yet, returning prioritized {@link RepertoireGap} entries.
 */
export async function scanRepertoireGaps(
  opts: ScanRepertoireGapsOptions,
): Promise<RepertoireGap[]> {
  const rep = opts.repertoire;
  const stem = detectOpeningStem(rep);
  const startFen = normalizeFen(opts.anchorFen ?? stem.tabiyaFen ?? rep.rootFen);
  const queue = opts.queue ?? defaultExplorerQueue;
  const maxGaps = opts.maxGaps ?? 12;

  let authFallbackActive = false;
  const fetchPositionExplorer = async (fen: NormalizedFen): Promise<LichessExplorerResponse> => {
    if (!authFallbackActive) {
      try {
        return await queue.enqueue({
          fen,
          ratings: opts.config.ratings,
          speeds: opts.config.speeds,
          endpoint: opts.config.explorerDb ?? 'lichess',
          signal: opts.signal,
        });
      } catch (err) {
        if (isLichessAuthError(err) && opts.fallbackOnAuthError !== false) {
          authFallbackActive = true;
          opts.onAuthFallback?.();
        } else {
          throw err;
        }
      }
    }
    return synthesizeFallbackExplorerResponse({
      fen,
      personalBook: opts.personalBook,
      signal: opts.signal,
    });
  };

  // BFS reachable nodes from `startFen` inside `rep`
  const visited = new Set<NormalizedFen>([startFen]);
  const bfsQueue: Array<{ fen: NormalizedFen; depth: number; lineSan: string[] }> = [
    { fen: startFen, depth: 0, lineSan: [] },
  ];
  const gaps: RepertoireGap[] = [];

  while (bfsQueue.length > 0 && gaps.length < maxGaps) {
    if (opts.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    const current = bfsQueue.shift()!;
    const node = rep.nodes[current.fen];
    if (!node) continue;

    // Traverse existing child nodes first
    for (const edge of node.edges) {
      if (!visited.has(edge.nextFen) && current.depth < opts.config.maxDepthPlies + 8) {
        visited.add(edge.nextFen);
        bfsQueue.push({
          fen: edge.nextFen,
          depth: current.depth + 1,
          lineSan: [...current.lineSan, edge.san],
        });
      }
    }

    // Only opponent-turn nodes can reveal uncovered opponent replies
    if (node.turn === rep.color) continue;

    const response = await fetchPositionExplorer(node.fen);
    const totalFromMoves = response.moves.reduce(
      (sum, m) => sum + (m.white ?? 0) + (m.draws ?? 0) + (m.black ?? 0),
      0,
    );
    const totalPositionGames = Math.max(
      totalFromMoves,
      (response.white ?? 0) + (response.draws ?? 0) + (response.black ?? 0),
    );
    if (totalPositionGames <= 0) continue;

    const minOppGames = computeEffectiveMinGames(
      opts.config.minCandidateGames ?? FALLBACK_MIN_CANDIDATE_GAMES,
      current.depth,
    );

    const commonReplies = selectOpponentReplies(node.fen, response, opts.config);
    for (const reply of commonReplies) {
      if (gaps.length >= maxGaps) break;
      const oppGames = reply.gameCount ?? 0;
      if (!response.estimated && oppGames < minOppGames) continue;
      const estimated = response.estimated ? { estimated: true } : {};

      const recordedOppEdge = node.edges.find((e) => e.uci === reply.uci);
      const childUserNode = rep.nodes[reply.nextFen];
      const hasUserReply = Boolean(recordedOppEdge && childUserNode && childUserNode.edges.length > 0);
      if (hasUserReply) continue;

      if (childUserNode && childUserNode.edges.length > 0) {
        // Already answered through another move order: only the link is missing, not a new reply.
        gaps.push({
          opponentNodeFen: node.fen,
          depthFromAnchor: current.depth,
          moveHistorySan: [...current.lineSan, reply.san],
          opponentMoveUci: reply.uci,
          opponentMoveSan: reply.san,
          userTargetFen: reply.nextFen,
          opponentMoveGames: oppGames,
          opponentPickRate: oppGames / totalPositionGames,
          recommendedReply: childUserNode.edges[0],
          topCandidates: childUserNode.edges.slice(0, 3),
          ...estimated,
        });
        continue;
      }

      const userResponse = await fetchPositionExplorer(reply.nextFen);
      const rankedReplies = await rankUserNodeCandidates(
        reply.nextFen,
        rep.color,
        userResponse,
        opts.config,
        opts.evaluateMoveDropCp,
        opts.personalBook,
        current.depth + 1,
        opts.signal,
      );
      if (rankedReplies.length === 0) continue;

      gaps.push({
        opponentNodeFen: node.fen,
        depthFromAnchor: current.depth,
        moveHistorySan: [...current.lineSan, reply.san],
        opponentMoveUci: reply.uci,
        opponentMoveSan: reply.san,
        userTargetFen: reply.nextFen,
        opponentMoveGames: oppGames,
        opponentPickRate: oppGames / totalPositionGames,
        recommendedReply: rankedReplies[0],
        topCandidates: rankedReplies.slice(0, 3),
        ...estimated,
      });
    }
  }

  return gaps.sort((a, b) => b.opponentMoveGames - a.opponentMoveGames);
}

/**
 * Crawl the Lichess Explorer and build or extend a repertoire branch.
 *
 * - At opponent nodes (`turn !== color`), includes all replies with `freq >= config.minOpponentFreq`
 *   up to 90% cumulative coverage.
 * - At user nodes (`turn === color`), ranks sound candidates by `computeVenomScore` and records
 *   the top 3 candidates in `topCandidates` for interactive Cyborg selection.
 * - In `'auto'` mode (default), commits the best candidate at each user node and crawls to
 *   `config.maxDepthPlies`. In `'cyborg'` mode, returns the top 3 candidates at the first user node
 *   for interactive selection.
 *
 * Extending an existing repertoire never changes what is there: recorded moves keep their place, comments,
 * marks and cards; everything before the anchor is locked; and the opening trunk ({@link trunkPositions}) gets
 * no second move of yours, even if the build starts there or transposes into it. Without any anchor, building
 * starts at the repertoire's tabiya.
 */
export async function autoBuildRepertoireBranch(
  opts: AutoBuildBranchOptions,
): Promise<AutoBuildBranchResult> {
  const now = opts.now ?? new Date();
  const id = opts.repertoire?.id ?? opts.id ?? globalThis.crypto.randomUUID();
  const name = opts.repertoire?.name ?? opts.name ?? 'Venom Repertoire';
  const color = opts.color;
  const fallbackStartFen = normalizeFen(
    opts.fen ?? opts.rootFen ?? opts.repertoire?.rootFen ?? STANDARD_START_FEN,
  );
  const rootFen = opts.repertoire?.rootFen ?? fallbackStartFen;
  const queue = opts.queue ?? defaultExplorerQueue;
  const mode = opts.mode ?? 'auto';
  const cyborgTopN = opts.cyborgTopN ?? 3;
  const maxDepth = Math.max(1, opts.config.maxDepthPlies);

  const nodes: Record<NormalizedFen, RepertoireNode> = {};
  if (opts.repertoire) {
    for (const [k, v] of Object.entries(opts.repertoire.nodes)) {
      nodes[k as NormalizedFen] = {
        ...v,
        edges: v.edges.map((e) => ({
          ...e,
          nags: [...e.nags],
          annotations: {
            arrows: [...e.annotations.arrows],
            circles: [...e.annotations.circles],
          },
        })),
      };
    }
  }

  const ensureNode = (fen: NormalizedFen): RepertoireNode => {
    let node = nodes[fen];
    if (!node) {
      node = {
        fen,
        turn: fen.split(' ')[1] === 'b' ? 'b' : 'w',
        edges: [],
      };
      nodes[fen] = node;
      opts.onProgress?.(Object.keys(nodes).length);
    }
    return node;
  };

  ensureNode(rootFen);

  // Resolve locked stem and search anchor FEN so pre-anchor moves are never altered
  let effectiveStem: OpeningStemPly[] = opts.lockedStem ?? [];
  const hasExplicitAnchor = (opts.anchorFen ?? opts.fen ?? opts.rootFen) !== undefined;
  if (!opts.lockedStem && opts.repertoire && (opts.anchorMode === 'tabiya' || !hasExplicitAnchor)) {
    const detected = detectOpeningStem(opts.repertoire, fallbackStartFen);
    effectiveStem = detected.fullTrail.slice(0, detected.defaultLockedPlyCount);
  }

  for (const step of effectiveStem) {
    const stemNode = ensureNode(step.fenBefore);
    ensureNode(step.fenAfter);
    if (!stemNode.edges.some((e) => e.uci === step.uci)) {
      stemNode.edges.push({
        uci: step.uci,
        san: step.san,
        nextFen: step.fenAfter,
        nags: [],
        annotations: { arrows: [], circles: [] },
      });
    }
  }

  const lockedPreAnchorFens = new Set<NormalizedFen>(effectiveStem.map((s) => s.fenBefore));
  const startFen = normalizeFen(
    opts.anchorFen ??
      (effectiveStem.length > 0 ? effectiveStem[effectiveStem.length - 1]!.fenAfter : fallbackStartFen),
  );
  ensureNode(startFen);
  for (const step of findSanPathToFen(opts.repertoire, startFen)) lockedPreAnchorFens.add(step.fenBefore);

  const trunkFens = trunkPositions(opts.repertoire, opts.lockedStem);

  let topCandidates: RepertoireEdge[] = [];
  let capturedTopCandidates = false;
  let authFallbackActive = false;
  let usedFallback = false;
  let gapsFound: RepertoireGap[] | undefined;

  if (opts.anchorMode === 'fill-gaps' && opts.repertoire) {
    gapsFound = await scanRepertoireGaps({
      repertoire: opts.repertoire,
      config: opts.config,
      anchorFen: startFen,
      queue,
      evaluateMoveDropCp: opts.evaluateMoveDropCp,
      personalBook: opts.personalBook,
      fallbackOnAuthError: opts.fallbackOnAuthError,
      onAuthFallback: () => {
        authFallbackActive = true;
        usedFallback = true;
        opts.onAuthFallback?.();
      },
      signal: opts.signal,
    });

    for (const gap of gapsFound) {
      if (topCandidates.length === 0 && gap.topCandidates.length > 0) {
        topCandidates = gap.topCandidates.slice(0, cyborgTopN);
      }
      if (!gap.recommendedReply || lockedPreAnchorFens.has(gap.opponentNodeFen)) continue;
      const oppNode = ensureNode(gap.opponentNodeFen);
      const userNode = ensureNode(gap.userTargetFen);
      if (!oppNode.edges.some((e) => e.uci === gap.opponentMoveUci)) {
        oppNode.edges.push({
          uci: gap.opponentMoveUci,
          san: gap.opponentMoveSan,
          nextFen: gap.userTargetFen,
          nags: [],
          annotations: { arrows: [], circles: [] },
          ...(gap.estimated ? {} : { gameCount: gap.opponentMoveGames }),
        });
      }
      ensureNode(gap.recommendedReply.nextFen);
      upsertBuiltEdge(userNode, gap.recommendedReply);
    }

    for (const node of Object.values(nodes)) {
      if (node.turn === color && node.edges.length > 0 && !node.card) {
        node.card = fromFsrsCard(createEmptyCard(now), {
          nodeFen: node.fen,
          repertoireId: id,
        });
      }
    }

    const repertoire: Repertoire = {
      ...opts.repertoire,
      id,
      name,
      color,
      rootFen,
      nodes,
      updatedAt: now.getTime(),
    };

    return {
      repertoire,
      rootFen,
      nodes,
      topCandidates,
      gapsFound,
      ...(usedFallback ? { usedFallback: true } : {}),
    };
  }

  const fetchPositionExplorer = async (fen: NormalizedFen): Promise<LichessExplorerResponse> => {
    if (!authFallbackActive) {
      try {
        return await queue.enqueue({
          fen,
          ratings: opts.config.ratings,
          speeds: opts.config.speeds,
          endpoint: opts.config.explorerDb ?? 'lichess',
          signal: opts.signal,
        });
      } catch (err) {
        if (isLichessAuthError(err) && opts.fallbackOnAuthError !== false) {
          authFallbackActive = true;
          usedFallback = true;
          opts.onAuthFallback?.();
        } else {
          throw err;
        }
      }
    }
    return synthesizeFallbackExplorerResponse({
      fen,
      personalBook: opts.personalBook,
      signal: opts.signal,
    });
  };

  // Track max remaining plies visited per normalized FEN to avoid redundant work on transpositions.
  const visitedRemainingPlies = new Map<NormalizedFen, number>();

  const crawl = async (fen: NormalizedFen, ply: number): Promise<void> => {
    if (opts.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    // Never mutate or overwrite pre-anchor locked stem positions via transposition/back-edges
    if (ply > 0 && lockedPreAnchorFens.has(fen)) {
      return;
    }
    const remaining = maxDepth - ply;
    if (remaining <= 0) return;

    const prevRemaining = visitedRemainingPlies.get(fen);
    if (prevRemaining !== undefined && prevRemaining >= remaining) {
      return;
    }
    visitedRemainingPlies.set(fen, remaining);

    const node = ensureNode(fen);
    const response = await fetchPositionExplorer(fen);

    if (node.turn === color) {
      const ranked = await rankUserNodeCandidates(
        fen,
        color,
        response,
        opts.config,
        opts.evaluateMoveDropCp,
        opts.personalBook,
        ply,
        opts.signal,
      );
      if (!capturedTopCandidates) {
        topCandidates = ranked.slice(0, cyborgTopN);
        capturedTopCandidates = true;
      }

      if (mode === 'cyborg') {
        // In interactive Cyborg mode, surface the top 3 candidates without auto-crawling deeper.
        for (const cand of ranked.slice(0, cyborgTopN)) {
          ensureNode(cand.nextFen);
          if (!node.edges.some((e) => e.uci === cand.uci)) {
            node.edges.push(cand);
          }
        }
        return;
      }

      // The opening itself is the user's choice: build behind its moves, not next to them.
      if (trunkFens.has(fen)) {
        const trunkMoves = opts.repertoire!.nodes[fen]!.edges;
        for (const move of trunkMoves) {
          const ranking = ranked.find((c) => c.uci === move.uci);
          if (ranking) upsertBuiltEdge(node, ranking);
        }
        for (const move of trunkMoves) await crawl(move.nextFen, ply + 1);
        return;
      }

      const best = ranked[0];
      if (!best) return;

      ensureNode(best.nextFen);
      upsertBuiltEdge(node, best);

      await crawl(best.nextFen, ply + 1);
    } else {
      const replies = selectOpponentReplies(fen, response, opts.config);
      for (const reply of replies) {
        ensureNode(reply.nextFen);
        if (!node.edges.some((e) => e.uci === reply.uci)) {
          node.edges.push(reply);
        }
      }
      for (const reply of replies) {
        await crawl(reply.nextFen, ply + 1);
      }
    }
  };

  await crawl(startFen, 0);

  // Initialize FSRS cards on trainable user nodes that do not already have one.
  for (const node of Object.values(nodes)) {
    if (node.turn === color && node.edges.length > 0 && !node.card) {
      node.card = fromFsrsCard(createEmptyCard(now), {
        nodeFen: node.fen,
        repertoireId: id,
      });
    }
  }

  const repertoire: Repertoire = {
    ...opts.repertoire,
    id,
    name,
    color,
    rootFen,
    nodes,
    updatedAt: now.getTime(),
  };

  return {
    repertoire,
    rootFen,
    nodes,
    topCandidates,
    ...(gapsFound ? { gapsFound } : {}),
    ...(usedFallback ? { usedFallback: true } : {}),
  };
}

/** Add a built move. If it is already recorded, only its statistics are refreshed. */
function upsertBuiltEdge(node: RepertoireNode, built: RepertoireEdge): void {
  const index = node.edges.findIndex((e) => e.uci === built.uci);
  const existing = node.edges[index];
  if (!existing) {
    node.edges.push(built);
    return;
  }
  const { gameCount, winRate, drawRate, venomScore, evalCp } = built;
  const stats = Object.fromEntries(
    Object.entries({ gameCount, winRate, drawRate, venomScore, evalCp }).filter(([, v]) => v !== undefined),
  );
  node.edges[index] = { ...existing, ...stats };
}

/** Build a complete repertoire (Phase 0 contract wrapper around `autoBuildRepertoireBranch`). */
export async function buildRepertoire(opts: BuildRepertoireOptions): Promise<Repertoire> {
  const result = await autoBuildRepertoireBranch({
    id: opts.id,
    name: opts.name,
    color: opts.color,
    rootFen: opts.rootFen,
    config: opts.config,
    signal: opts.signal,
    onProgress: opts.onProgress,
    queue: opts.queue,
    evaluateMoveDropCp: opts.evaluateMoveDropCp,
    mode: 'auto',
  });
  return result.repertoire;
}
