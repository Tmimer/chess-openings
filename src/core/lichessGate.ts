/**
 * Single-concurrency gate for every Lichess API call made from the browser (explorer, studies, game export).
 *
 * - One task at a time, in call order.
 * - HTTP 429 starts a 60 s cooldown that outlives the failed request: whoever is next waits it out
 *   (or fails at once, if it asked to).
 *
 * The app shares one instance, {@link sharedLichessGate}. Tests create their own.
 */

export const LICHESS_COOLDOWN_MS = 60_000;

/** Lichess answered HTTP 429, or a cooldown from an earlier 429 is still running. */
export class LichessRateLimitError extends Error {
  readonly status = 429;
  /** Milliseconds until requests may be sent again. */
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number, message?: string) {
    super(message ?? `Lichess HTTP 429 rate limit reached. Try again in ${Math.ceil(retryAfterMs / 1000)} s.`);
    this.name = 'LichessRateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

/** `setTimeout` as a promise that rejects when `signal` aborts. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface LichessGateOptions {
  cooldownMs?: number;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface GateFetchOptions {
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  /** How often to wait out a 429 and try again before giving up (default 0). */
  maxRetries?: number;
  /** Fail at once instead of waiting when a cooldown is already running. */
  failFast?: boolean;
}

export class LichessRequestGate {
  private readonly cooldownMs: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private tail: Promise<unknown> = Promise.resolve();
  private cooldownUntil = 0;
  private active = 0;
  private peak = 0;

  constructor(options: LichessGateOptions = {}) {
    this.cooldownMs = options.cooldownMs ?? LICHESS_COOLDOWN_MS;
    this.sleepFn = options.sleepFn ?? abortableSleep;
    this.now = options.now ?? Date.now;
  }

  /** Network tasks running right now (0 or 1). */
  get inFlightCount(): number {
    return this.active;
  }

  /** Highest number of simultaneous network tasks ever seen (always <= 1). */
  get peakConcurrency(): number {
    return this.peak;
  }

  get cooldownRemainingMs(): number {
    return Math.max(0, this.cooldownUntil - this.now());
  }

  /** Start (or extend) the cooldown, e.g. because the server proxy reported a 429. */
  noteRateLimited(ms: number = this.cooldownMs): void {
    this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + ms);
  }

  /** Run `task` once every earlier task has settled. */
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * One HTTP request in its own turn. Resolves with any response except 429.
   * @throws LichessRateLimitError when still rate-limited after `maxRetries` waits.
   */
  fetch(url: string, init: RequestInit = {}, options: GateFetchOptions = {}): Promise<Response> {
    if (options.failFast && this.cooldownRemainingMs > 0) {
      return Promise.reject(new LichessRateLimitError(this.cooldownRemainingMs));
    }
    return this.run(() => this.fetchNow(url, init, options));
  }

  /** {@link fetch} without queueing: only call it from inside a {@link run} task. */
  async fetchNow(url: string, init: RequestInit = {}, options: GateFetchOptions = {}): Promise<Response> {
    const { signal, maxRetries = 0 } = options;
    const fetchFn = options.fetchFn ?? ((...args) => globalThis.fetch(...args));
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    try {
      for (let attempt = 0; ; attempt += 1) {
        const wait = this.cooldownRemainingMs;
        if (wait > 0) {
          if (options.failFast && attempt === 0) throw new LichessRateLimitError(wait);
          await this.sleepFn(wait, signal);
          this.cooldownUntil = 0;
        }
        if (signal?.aborted) throw abortReason(signal);
        const response = await fetchFn(url, signal ? { ...init, signal } : init);
        if (response.status !== 429) return response;
        if (attempt >= maxRetries) {
          this.noteRateLimited();
          throw new LichessRateLimitError(this.cooldownMs);
        }
        // Sleep the full cooldown here rather than `cooldownRemainingMs`, which has already shrunk.
        this.noteRateLimited();
        await this.sleepFn(this.cooldownMs, signal);
        this.cooldownUntil = 0;
      }
    } finally {
      this.active -= 1;
    }
  }
}

/** The app-wide gate. */
export const sharedLichessGate = new LichessRequestGate();
