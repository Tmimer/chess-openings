/**
 * Requests to our own FastAPI backend (`/api/lichess/...`), which passes them on to Lichess with the server's
 * `LICHESS_API_TOKEN`, one at a time, and with a cooldown after HTTP 429.
 *
 * There may be no backend at all: the app also runs on static hosts (GitHub Pages), which answer unknown paths
 * with an HTML page, often even with status 200. Such answers count as "no backend here".
 */

/** Where the user's backend lives, if not on the same origin (set in the app's settings). */
export const API_URL_STORAGE_KEY = 'venomrep:apiBaseUrl';

export function readStoredApiBaseUrl(): string {
  try {
    return globalThis.localStorage?.getItem(API_URL_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export interface BackendRequest {
  /** Backend origin; empty = same origin. */
  baseUrl?: string;
  fetchFn: typeof fetch;
  /** The user's Lichess token, for a server that has none of its own. */
  token?: string;
  /**
   * Send the token right away. Only for a backend that has asked for it before: until it has answered 401 or
   * 403, "the backend" may just as well be the static host the app is served from.
   */
  tokenKnownToBeNeeded?: boolean;
  signal?: AbortSignal;
}

export interface BackendAnswer {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
  /** The backend only answered after it got the user's token. */
  neededToken: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * GET `path` from the backend. `null` = there is none, or it doesn't know the route. Errors that the backend
 * itself reports (including a 5xx when it can't reach Lichess) are returned as they are.
 * Rejects only when `signal` aborts.
 */
export async function askBackend(path: string, request: BackendRequest): Promise<BackendAnswer | null> {
  const { token, signal, fetchFn } = request;
  const base = (request.baseUrl ?? '').trim().replace(/\/+$/, '');

  const send = async (withToken: boolean): Promise<BackendAnswer | null> => {
    let response: Response;
    let body: unknown;
    try {
      response = await fetchFn(`${base}${path}`, {
        headers: { Accept: 'application/json', ...(withToken && token ? { 'X-Lichess-Token': token } : {}) },
        signal,
      });
      body = await response.json();
    } catch (err) {
      if (signal?.aborted) throw err;
      return null;
    }
    if (!isRecord(body)) return null;
    // "Not Found" is FastAPI's answer for a route it doesn't have.
    if (!response.ok && (!('detail' in body) || body.detail === 'Not Found')) return null;
    // OriginGuard rejects unauthorized browser origins with 403 ("This page may not use the sync server");
    // treat that as "backend unavailable to this page" rather than a private Lichess study (and don't retry with token).
    if (
      response.status === 403 &&
      typeof body.detail === 'string' &&
      /may not use the sync server/i.test(body.detail)
    ) {
      return null;
    }
    return { ok: response.ok, status: response.status, body, headers: response.headers, neededToken: withToken };
  };

  const first = Boolean(token && request.tokenKnownToBeNeeded);
  const answer = await send(first);
  if (token && !first && (answer?.status === 401 || answer?.status === 403)) return send(true);
  return answer;
}

/** Milliseconds the backend asks us to wait after a 429. */
export function retryAfterMs(headers: Headers): number {
  return (Number(headers.get('Retry-After')) || 60) * 1000;
}
