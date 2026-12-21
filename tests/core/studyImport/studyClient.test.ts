/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LichessRateLimitError, LichessRequestGate } from '../../../src/core/lichessGate';
import { setLichessToken } from '../../../src/core/lichessToken';
import {
  extractStudyId,
  fetchLichessStudy,
  loadLichessStudy,
  PRESET_LICHESS_STUDIES,
  StudyFetchError,
} from '../../../src/core/studyImport';

const PGN = '[Event "S: One"]\n\n1. e4 e5 *\n';
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

/** `fetch` that answers backend and lichess.org calls separately and records what was sent. */
function network(proxy: () => Response | Promise<Response>, direct: () => Response | Promise<Response> = () => new Response(PGN)) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    return url.startsWith('https://lichess.org/') ? direct() : proxy();
  }) as unknown as typeof fetch;
  return { calls, options: { fetchFn, gate: new LichessRequestGate() } };
}

const offline = () => Promise.reject(new TypeError('Failed to fetch'));
const failure = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);

afterEach(() => void setLichessToken(''));

describe('fetchLichessStudy', () => {
  it('uses the backend if there is one', async () => {
    setLichessToken('lip_me');
    const body = { studyId: 'j43moXo6', pgn: PGN, fetchedAt: '2026-12-19T00:00:00.000Z', cached: true };
    const { calls, options } = network(() => json(body));
    const got = await fetchLichessStudy('https://lichess.org/study/j43moXo6/abcdefgh', options);
    expect(got).toEqual({ ...body, source: 'proxy' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('/api/lichess/study/j43moXo6');
    expect(calls[0]!.headers).not.toHaveProperty('X-Lichess-Token');
  });

  it('sends the saved token to the backend only after it was asked for one', async () => {
    setLichessToken('lip_me');
    const answers = [json({ detail: 'private' }, 403), json({ pgn: PGN })];
    const { calls, options } = network(() => answers.shift()!);
    expect((await fetchLichessStudy('j43moXo6', options)).source).toBe('proxy');
    expect(calls.map((c) => c.headers['X-Lichess-Token'])).toEqual([undefined, 'lip_me']);

    const refused = network(() => json({ detail: 'private' }, 403));
    expect(((await failure(fetchLichessStudy('j43moXo6', refused.options))) as StudyFetchError).code).toBe('private');
    expect(refused.calls).toHaveLength(2);
  });

  it.each([
    ['the backend is down', offline],
    ['the dev server proxy fails', () => new Response('', { status: 500 })],
    ['a static host serves its HTML page', () => new Response('<!doctype html>', { status: 200 })],
    ['a static host answers 404', () => new Response('<html>404</html>', { status: 404 })],
    ['an older backend lacks the route', () => json({ detail: 'Not Found' }, 404)],
    ['OriginGuard refuses the page', () => json({ detail: 'This page may not use the sync server' }, 403)],
    ['the backend cannot reach Lichess', () => json({ detail: 'Could not reach Lichess' }, 502)],
  ])('goes to lichess.org when %s', async (_name, proxy) => {
    const { calls, options } = network(proxy);
    const got = await fetchLichessStudy('j43moXo6', { ...options, token: 'lip_x' });
    expect(got).toMatchObject({ pgn: PGN, source: 'direct', cached: false });
    expect(calls[1]!.url).toBe(
      'https://lichess.org/api/study/j43moXo6.pgn?comments=true&variations=true&clocks=false&orientation=true',
    );
    expect(calls[1]!.headers.Authorization).toBe('Bearer lip_x');
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'private'],
    [404, 'not-found'],
  ])('reports HTTP %i from the backend as "%s" without asking Lichess again', async (status, code) => {
    const { calls, options } = network(() => json({ detail: 'Study j43moXo6 ...' }, status));
    const err = await failure(fetchLichessStudy('j43moXo6', options));
    expect(err).toBeInstanceOf(StudyFetchError);
    expect((err as StudyFetchError).code).toBe(code);
    expect(calls).toHaveLength(1);
  });

  it('a 429 from the backend starts the shared cooldown and is not worked around', async () => {
    const { calls, options } = network(() => json({ detail: 'slow down' }, 429, { 'Retry-After': '42' }));
    const err = await failure(fetchLichessStudy('j43moXo6', options));
    expect(err).toBeInstanceOf(LichessRateLimitError);
    expect((err as LichessRateLimitError).retryAfterMs).toBe(42_000);
    expect(options.gate.cooldownRemainingMs).toBeGreaterThan(41_000);
    expect(calls).toHaveLength(1);
  });

  it('a 429 from Lichess blocks the next direct call too', async () => {
    const { calls, options } = network(offline, () => new Response('', { status: 429 }));
    expect(await failure(fetchLichessStudy('j43moXo6', options))).toBeInstanceOf(LichessRateLimitError);
    expect(await failure(fetchLichessStudy('eiZ1Cmyl', options))).toBeInstanceOf(LichessRateLimitError);
    expect(calls.filter((c) => c.url.startsWith('https://lichess.org/'))).toHaveLength(1);
  });

  it('maps direct failures', async () => {
    const code = async (direct: () => Response | Promise<Response>) =>
      ((await failure(fetchLichessStudy('j43moXo6', network(offline, direct).options))) as StudyFetchError).code;
    expect(await code(() => new Response('', { status: 404 }))).toBe('not-found');
    expect(await code(() => new Response('', { status: 503 }))).toBe('network');
    expect(await code(offline)).toBe('network');
  });

  it('rejects bad ids without any request and passes aborts through', async () => {
    const { calls, options } = network(() => json({}));
    expect(((await failure(fetchLichessStudy('https://evil.example/study/j43moXo6', options))) as StudyFetchError).code).toBe('invalid-id');
    expect(calls).toHaveLength(0);

    const controller = new AbortController();
    const aborting = network(() => {
      controller.abort();
      return Promise.reject(controller.signal.reason);
    });
    const err = await failure(fetchLichessStudy('j43moXo6', { ...aborting.options, signal: controller.signal }));
    expect((err as DOMException).name).toBe('AbortError');
    expect(aborting.calls).toHaveLength(1);
  });

  it('loadLichessStudy parses what it fetched', async () => {
    const { options } = network(() => json({ pgn: PGN, fetchedAt: '2026-12-19T00:00:00.000Z', cached: false }));
    const s = await loadLichessStudy('j43moXo6', options);
    expect(s).toMatchObject({ studyId: 'j43moXo6', fetchedAt: '2026-12-19T00:00:00.000Z', source: 'proxy' });
    expect(s.chapters[0]).toMatchObject({ title: 'S: One', totalPlies: 2 });
  });
});

describe('study ids and presets', () => {
  it('extracts ids by the same rules as the backend', () => {
    for (const ok of ['j43moXo6', ' j43moXo6 ', 'lichess.org/study/j43moXo6', 'https://www.lichess.org/study/j43moXo6/AbCd1234#3', 'https://lichess.org/study/embed/j43moXo6/AbCd1234', 'https://lichess.org/api/study/j43moXo6.pgn']) {
      expect(extractStudyId(ok), ok).toBe('j43moXo6');
    }
    for (const bad of ['', 'short', 'j43moXo6x', 'https://lichess.org.evil.example/study/j43moXo6', 'https://lichess.org@evil.example/study/j43moXo6', 'https://lichess.org/study/by/someone', 'ftp://lichess.org/study/j43moXo6', 'http://[bad']) {
      expect(extractStudyId(bad), bad).toBeNull();
    }
  });

  it('lists exactly the presets of CONTRACTS.md Section 5', () => {
    const contract = readFileSync(resolve(process.cwd(), 'CONTRACTS.md'), 'utf8');
    const rows = [...contract.matchAll(/^\* `(\w{8})` \| (.+?) \| (White|Black) \| (.+?)\s*$/gm)].map((m) => [
      m[1], m[2], m[3]!.toLowerCase(), m[4],
    ]);
    expect(rows).toHaveLength(9);
    expect(PRESET_LICHESS_STUDIES.map((p) => [p.id, p.label, p.side, p.notes])).toEqual(rows);
    for (const p of PRESET_LICHESS_STUDIES) expect(p.url).toBe(`https://lichess.org/study/${p.id}`);
  });
});
