/** Explorer requests through our own backend (E2E_BUGS.md P0-3), and what happens without one. */
import { describe, expect, it } from 'vitest';
import {
  autoBuildRepertoireBranch,
  LichessAuthError,
  LichessExplorerQueue,
  scanRepertoireGaps,
} from '../../src/core/lichessAutoBuilder';
import { LichessRequestGate } from '../../src/core/lichessGate';
import { synthesizeFallbackExplorerResponse } from '../../src/core/explorerFallback';
import { compilePgnToRepertoire, STANDARD_START_FEN } from '../../src/core/pgnCompiler';
import type { VenomConfig } from '../../src/core/types';

const FEN = STANDARD_START_FEN;
const DATA = { white: 60, draws: 10, black: 30, moves: [{ uci: 'e2e4', san: 'e4', white: 60, draws: 10, black: 30 }] };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

function network(backend: (headers: Record<string, string>) => Response, direct: () => Response = () => json(DATA)) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, headers });
    return url.startsWith('https://explorer.lichess.ovh/') ? direct() : backend(headers);
  }) as unknown as typeof fetch;
  let now = 1_000;
  const sleeps: number[] = [];
  const gate = new LichessRequestGate({ now: () => now, sleepFn: async (ms) => { sleeps.push(ms); now += ms; } });
  const make = (token?: string, url = '') =>
    new LichessExplorerQueue({
      fetchFn, gate, token, storage: { getItem: () => null }, backendUrl: () => url,
      cache: { get: () => undefined, set: () => undefined },
    });
  return { calls, sleeps, make };
}

describe('explorer requests', () => {
  it('go to the backend, with the query Lichess would get, and not to Lichess', async () => {
    const { calls, make } = network(() => json(DATA));
    const queue = make(undefined, 'http://localhost:8000/');
    expect(await queue.enqueue({ fen: FEN, ratings: [2000, 1800], speeds: ['blitz'] })).toEqual(DATA);
    await queue.enqueue({ fen: FEN, endpoint: 'masters' });
    const [lichess, masters] = calls.map((c) => new URL(c.url));
    expect(calls).toHaveLength(2);
    expect(lichess!.origin + lichess!.pathname).toBe('http://localhost:8000/api/lichess/explorer/lichess');
    expect(Object.fromEntries(lichess!.searchParams)).toMatchObject({ fen: FEN, ratings: '1800,2000', speeds: 'blitz' });
    expect(masters!.pathname).toBe('/api/lichess/explorer/masters');
  });

  it('send the user\'s token only to a backend that asked for it, and then right away', async () => {
    const { calls, make } = network((h) => (h['X-Lichess-Token'] ? json(DATA) : json({ detail: 'token required' }, 401)));
    const queue = make('lip_me');
    await queue.enqueue({ fen: FEN });
    await queue.enqueue({ fen: FEN });
    expect(calls.map((c) => c.headers['X-Lichess-Token'])).toEqual([undefined, 'lip_me', 'lip_me']);
  });

  it('report a missing token without asking Lichess a second time', async () => {
    const { calls, make } = network(() => json({ detail: 'token required' }, 401));
    await expect(make().enqueue({ fen: FEN })).rejects.toBeInstanceOf(LichessAuthError);
    expect(calls).toHaveLength(1);
  });

  it('wait out the backend\'s cooldown, for as long as it says', async () => {
    const answers = [json({ detail: 'slow down' }, 429, { 'Retry-After': '150' }), json(DATA)];
    const { calls, sleeps, make } = network(() => answers.shift()!);
    expect(await make().enqueue({ fen: FEN })).toEqual(DATA);
    expect(sleeps).toEqual([150_000]);
    expect(calls.every((c) => c.url.startsWith('/api/'))).toBe(true);
  });

  it.each([
    ['a static host with HTML', () => new Response('<!doctype html>', { status: 200 })],
    ['a static host with a 404', () => new Response('nope', { status: 404 })],
    ['an older backend', () => json({ detail: 'Not Found' }, 404)],
    ['JSON that is no explorer answer', () => json({ hello: 1 })],
  ])('go to Lichess directly next to %s, without asking there every time', async (_name, backend) => {
    const { calls, make } = network(backend);
    const queue = make('lip_me');
    expect(await queue.enqueue({ fen: FEN })).toEqual(DATA);
    await queue.enqueue({ fen: FEN });
    expect(calls.map((c) => c.url.startsWith('https://explorer.lichess.ovh/'))).toEqual([false, true, true]);
    expect(calls[0]!.headers).not.toHaveProperty('X-Lichess-Token');
    expect(calls[1]!.headers.Authorization).toBe('Bearer lip_me');
  });

  it('go to Lichess directly when the backend can\'t reach it, and keep trying the backend', async () => {
    const { calls, make } = network(() => json({ detail: 'Could not reach Lichess' }, 502));
    const queue = make();
    await queue.enqueue({ fen: FEN });
    await queue.enqueue({ fen: FEN });
    expect(calls).toHaveLength(4);
  });
});

describe('estimates made without Lichess (P1-7)', () => {
  const config: VenomConfig = {
    ratings: [1800], speeds: ['blitz'], style: 'venomous', minOpponentFreq: 0.05, minSurpriseFreq: 0.015,
    maxSurpriseFreq: 0.15, maxEvalDropCp: 1000, maxDepthPlies: 2, minCandidateGames: 500,
  };
  const queue401 = () =>
    new LichessExplorerQueue({
      cache: { get: () => undefined, set: () => undefined },
      fetchFn: (async () => new Response('', { status: 401 })) as unknown as typeof fetch,
    });

  it('are marked, and never stored as game statistics', async () => {
    const answer = await synthesizeFallbackExplorerResponse({
      fen: FEN, evaluateMultiPv: async () => [{ rank: 1, evalCp: 30, pvUci: ['e2e4'], pvSan: ['e4'] }],
    });
    expect(answer.estimated).toBe(true);

    const { repertoire, usedFallback } = await autoBuildRepertoireBranch({ color: 'w', config, queue: queue401() });
    expect(usedFallback).toBe(true);
    const edges = Object.values(repertoire.nodes).flatMap((n) => n.edges);
    expect(edges.length).toBeGreaterThan(1);
    for (const edge of edges) {
      expect(edge.gameCount).toBeUndefined();
      expect(edge.winRate).toBeUndefined();
      expect(edge.drawRate).toBeUndefined();
    }
  });

  it('still find gaps, marked as estimated', async () => {
    const rep = compilePgnToRepertoire('1. e4 a6 *', 'R', 'w', { id: 'r' });
    const gaps = await scanRepertoireGaps({
      repertoire: rep, config, anchorFen: rep.nodes[rep.rootFen]!.edges[0]!.nextFen, queue: queue401(), maxGaps: 2,
    });
    expect(gaps.length).toBeGreaterThan(0);
    expect(gaps.every((g) => g.estimated)).toBe(true);
  });
});
