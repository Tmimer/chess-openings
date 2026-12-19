/**
 * Download a Lichess study: first through the local backend (`/api/lichess/study/{id}`), and straight from
 * lichess.org if no backend is running (e.g. on GitHub Pages).
 *
 * An answer *from our backend* is final, with one exception: if it can't reach Lichess (5xx), the browser
 * tries itself. In particular a 429 is never worked around; it starts the shared cooldown instead.
 *
 * The saved token only goes to the backend once it has answered 401 or 403: before that, "the backend" may
 * just as well be the static host the app is served from.
 */
import { LichessRateLimitError, sharedLichessGate } from '../lichessGate';
import type { LichessRequestGate } from '../lichessGate';
import { getLichessToken } from '../lichessToken';
import { extractStudyId } from './studyId';
import { parseStudyPgn } from './studyParser';
import type { ParsedStudyResult } from './studyParser';

export type StudyFetchErrorCode = 'invalid-id' | 'unauthorized' | 'private' | 'not-found' | 'network';

export class StudyFetchError extends Error {
  readonly code: StudyFetchErrorCode;
  constructor(code: StudyFetchErrorCode, message: string) {
    super(message);
    this.name = 'StudyFetchError';
    this.code = code;
  }
}

export interface FetchStudyOptions {
  /** Backend origin. Default: same origin. */
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
  /** Lichess token. Default: the one saved in settings. */
  token?: string;
  signal?: AbortSignal;
  /** Default: the app-wide gate. */
  gate?: LichessRequestGate;
}

export interface FetchedStudy {
  studyId: string;
  pgn: string;
  fetchedAt: string;
  /** Served from the backend's cache. */
  cached: boolean;
  source: 'proxy' | 'direct';
}

function errorForStatus(status: number, studyId: string): StudyFetchError {
  switch (status) {
    case 400:
      return new StudyFetchError('invalid-id', `"${studyId}" is not a valid Lichess study id`);
    case 401:
      return new StudyFetchError('unauthorized', 'Lichess rejected the API token, or one is required');
    case 403:
      return new StudyFetchError('private', `Study ${studyId} is private or its author turned off exports`);
    case 404:
      return new StudyFetchError('not-found', `Study ${studyId} was not found on Lichess`);
    default:
      return new StudyFetchError('network', `Lichess answered with HTTP ${status}`);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** `null` = no usable backend here; try Lichess directly. */
async function fetchViaProxy(
  studyId: string,
  options: FetchStudyOptions,
  fetchFn: typeof fetch,
  token: string | undefined,
  gate: LichessRequestGate,
  sendToken = false,
): Promise<FetchedStudy | null> {
  const base = (options.apiBaseUrl ?? '').trim().replace(/\/+$/, '');
  let response: Response;
  let body: unknown;
  try {
    response = await fetchFn(`${base}/api/lichess/study/${studyId}`, {
      headers: { Accept: 'application/json', ...(token && sendToken ? { 'X-Lichess-Token': token } : {}) },
      signal: options.signal,
    });
    // A static host answers unknown paths with an HTML page, often even with status 200.
    body = await response.json();
  } catch (err) {
    if (options.signal?.aborted) throw err;
    return null;
  }
  if (!isRecord(body)) return null;
  if (response.ok) {
    if (typeof body.pgn !== 'string') return null;
    return {
      studyId,
      pgn: body.pgn,
      fetchedAt: typeof body.fetchedAt === 'string' ? body.fetchedAt : new Date().toISOString(),
      cached: body.cached === true,
      source: 'proxy',
    };
  }
  const isOurs = 'detail' in body && body.detail !== 'Not Found'; // FastAPI's answer for a route it doesn't have
  if (!isOurs || response.status >= 500) return null;
  if (token && !sendToken && (response.status === 401 || response.status === 403)) {
    return fetchViaProxy(studyId, options, fetchFn, token, gate, true);
  }
  if (response.status === 429) {
    const seconds = Number(response.headers.get('Retry-After')) || 60;
    gate.noteRateLimited(seconds * 1000);
    throw new LichessRateLimitError(seconds * 1000);
  }
  throw errorForStatus(response.status, studyId);
}

/**
 * Download a study's PGN by id or URL.
 * @throws StudyFetchError with a `code` to show the right message
 * @throws LichessRateLimitError with `retryAfterMs`
 */
export async function fetchLichessStudy(idOrUrl: string, options: FetchStudyOptions = {}): Promise<FetchedStudy> {
  const studyId = extractStudyId(idOrUrl);
  if (!studyId) throw errorForStatus(400, idOrUrl.trim());
  const fetchFn: typeof fetch = options.fetchFn ?? ((...args) => globalThis.fetch(...args));
  const gate = options.gate ?? sharedLichessGate;
  const token = getLichessToken(options.token);

  const viaProxy = await fetchViaProxy(studyId, options, fetchFn, token, gate);
  if (viaProxy) return viaProxy;

  const url = `https://lichess.org/api/study/${studyId}.pgn?comments=true&variations=true&clocks=false&orientation=true`;
  let answer: { ok: boolean; status: number; pgn: string };
  try {
    answer = await gate.fetch(
      url,
      { headers: { Accept: 'application/x-chess-pgn', ...(token ? { Authorization: `Bearer ${token}` } : {}) } },
      { fetchFn, signal: options.signal, failFast: true },
      // Big studies take a while to arrive: the next Lichess request waits for the whole body.
      async (response) => ({
        ok: response.ok,
        status: response.status,
        pgn: response.ok ? await response.text() : '',
      }),
    );
  } catch (err) {
    if (err instanceof LichessRateLimitError || options.signal?.aborted) throw err;
    throw new StudyFetchError('network', 'Could not reach Lichess. Check your connection and try again.');
  }
  if (!answer.ok) throw errorForStatus(answer.status, studyId);
  return { studyId, pgn: answer.pgn, fetchedAt: new Date().toISOString(), cached: false, source: 'direct' };
}

/** {@link fetchLichessStudy} + {@link parseStudyPgn}. */
export async function loadLichessStudy(
  idOrUrl: string,
  options: FetchStudyOptions = {},
): Promise<ParsedStudyResult & Pick<FetchedStudy, 'cached' | 'source'>> {
  const { pgn, studyId, fetchedAt, cached, source } = await fetchLichessStudy(idOrUrl, options);
  return { ...parseStudyPgn(pgn, { studyId, fetchedAt }), cached, source };
}
