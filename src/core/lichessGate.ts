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
    try {
      if (typeof globalThis.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        globalThis.dispatchEvent(
          new CustomEvent('venomrep:lichess-rate-limit', { detail: { retryAfterMs: this.cooldownRemainingMs } }),
        );
      }
    } catch {
      // Ignore event dispatch errors in restricted environments.
    }
  }

  /**
   * Run `task` once every earlier task has settled. If `signal` aborts, the caller gets the rejection at once
   * (not after everybody ahead has finished a 60 s cooldown), and a task that hasn't started never does.
   */
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const start = async (): Promise<T> => {
      if (signal?.aborted) throw abortReason(signal);
      return task();
    };
    const result = this.tail.then(start, start);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    if (!signal) return result;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(abortReason(signal));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      void result.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  /**
   * One HTTP request in its own turn. Resolves with any response except 429.
   *
   * The turn ends when the answer *starts*. To keep it until the body has arrived, so that the next request
   * really only goes out afterwards, read the body in `read`.
   * @throws LichessRateLimitError when still rate-limited after `maxRetries` waits.
   */
  fetch(url: string, init?: RequestInit, options?: GateFetchOptions): Promise<Response>;
  fetch<T>(
    url: string,
    init: RequestInit,
    options: GateFetchOptions,
    read: (response: Response) => Promise<T>,
  ): Promise<T>;
  fetch<T>(
    url: string,
    init: RequestInit = {},
    options: GateFetchOptions = {},
    read?: (response: Response) => Promise<T>,
  ): Promise<Response | T> {
    if (options.failFast && this.cooldownRemainingMs > 0) {
      return Promise.reject(new LichessRateLimitError(this.cooldownRemainingMs));
    }
    return this.run<Response | T>(async () => {
      const response = await this.fetchNow(url, init, options);
      return read ? read(response) : response;
    }, options.signal);
  }

  /** Sleep for `ms`. If the cooldown was extended meanwhile, what is left of it stays in force. */
  private async sleepOut(ms: number, signal?: AbortSignal): Promise<void> {
    const until = this.cooldownUntil;
    await this.sleepFn(ms, signal);
    if (this.cooldownUntil === until) this.cooldownUntil = 0;
  }

  /** {@link fetch} without queueing: only call it from inside a {@link run} task. */
  async fetchNow(url: string, init: RequestInit = {}, options: GateFetchOptions = {}): Promise<Response> {
    const { signal, maxRetries = 0 } = options;
    const fetchFn = options.fetchFn ?? ((...args) => globalThis.fetch(...args));
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    try {
      for (let attempt = 0; ; attempt += 1) {
        for (let wait = this.cooldownRemainingMs; wait > 0; wait = this.cooldownRemainingMs) {
          if (options.failFast && attempt === 0) throw new LichessRateLimitError(wait);
          await this.sleepOut(wait, signal);
        }
        if (signal?.aborted) throw abortReason(signal);
        const response = await fetchFn(url, signal ? { ...init, signal } : init);
        if (response.status !== 429) return response;
        // 60 s, or longer if the answer asks for it (our backend passes on what is left of its cooldown).
        const asked = (Number(response.headers?.get?.('Retry-After')) || 0) * 1000;
        const cooldown = Math.max(this.cooldownMs, asked);
        this.noteRateLimited(cooldown);
        if (attempt >= maxRetries) throw new LichessRateLimitError(cooldown);
        // Sleep the full cooldown here rather than `cooldownRemainingMs`, which has already shrunk.
        await this.sleepOut(cooldown, signal);
      }
    } finally {
      this.active -= 1;
    }
  }
}

/** The app-wide gate. */
export const sharedLichessGate = new LichessRequestGate();
