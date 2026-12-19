/** Network behaviour of the personal game harvester: odd chunk borders, interrupted downloads, month borders. */
import { describe, expect, it } from 'vitest';
import { LichessRequestGate } from '../../src/core/lichessGate';
import {
  createEmptyPersonalBook,
  sameIndexFilters,
  streamChessComArchives,
  streamLichessPersonalGames,
} from '../../src/core/personalBookEngine';
import type { PersonalBook } from '../../src/core/types';

const book = (platform: 'lichess' | 'chesscom' = 'lichess') =>
  createEmptyPersonalBook({ username: 'Hero', platform, color: 'w' });

const game = (i: number, moves: string) =>
  JSON.stringify({
    id: `g${i}`, variant: 'standard', createdAt: 1_000 + i, lastMoveAt: 2_000 + i, winner: i % 3 ? 'white' : 'black', moves,
    opening: { name: 'Réti – הגנה 🐉 {"}' },
    players: { white: { user: { name: 'Hero' }, rating: 1500 }, black: { user: { name: `Gegner_${i}` }, rating: 1600 } },
  });
const LINES = [game(1, 'e4 e5 Nf3'), game(2, 'd4 d5'), game(3, 'e4 c5 Nf3 d6'), game(4, 'Nf3 Nf6 c4'), game(5, 'e4 e5 Bc4')];

const streamOf = (bytes: Uint8Array, sizes: () => number) => {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      const size = sizes();
      controller.enqueue(bytes.slice(at, at + size)); // size 0: an empty chunk
      at += size;
    },
  });
};

async function harvest(body: BodyInit, into: PersonalBook = book()): Promise<PersonalBook> {
  await streamLichessPersonalGames({
    book: into,
    gate: new LichessRequestGate(),
    batchSize: 2,
    fetchFn: (async () => new Response(body)) as unknown as typeof fetch,
  });
  return into;
}

describe('Lichess NDJSON stream', () => {
  it('reads the same games wherever the network cuts the stream', async () => {
    const reference = await harvest(LINES.join('\n'));
    expect(reference.totalGamesIndexed).toBe(LINES.length);
    expect(reference.lastSyncedTimestampMs).toBe(1_005);

    for (const text of [LINES.join('\n'), `${LINES.join('\n')}\n`, `${LINES.join('\r\n')}\r\n\r\n`, `\n\n${LINES.join('\n\n')}\n`]) {
      const bytes = new TextEncoder().encode(text);
      // One byte at a time also cuts every multi-byte character.
      for (const size of [1, 2, 3, 7, 64, bytes.length]) {
        expect(await harvest(streamOf(bytes, () => size))).toEqual(reference);
      }
      let n = 0;
      expect(await harvest(streamOf(bytes, () => (n++ * 7) % 23))).toEqual(reference);
    }
  });

  it('skips a broken line and a game cut off at the end, and continues after the last complete one', async () => {
    const cut = `${LINES[0]}\n{"oops"\n${LINES[1]}\n${LINES[2]!.slice(0, 80)}`;
    const partial = await harvest(cut);
    expect(partial.totalGamesIndexed).toBe(2);
    expect(partial.lastSyncedTimestampMs).toBe(1_002);
    // The next download starts at that time, inclusive: nothing is missing, nothing counted twice.
    const complete = await harvest(LINES.slice(1).join('\n'), partial);
    expect(complete.nodes).toEqual((await harvest(LINES.join('\n'))).nodes);
  });

  it('keeps what arrived before the connection broke, and stops the download', async () => {
    let cancelled = false;
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return new Promise(() => {}); // more games would follow
        sent = true;
        controller.enqueue(new TextEncoder().encode(`${LINES[0]}\n${LINES[1]}\n`));
        return undefined;
      },
      cancel() {
        cancelled = true;
      },
    });
    const target = book();
    const failing = {
      begin: () => ({
        indexBatch: async () => {
          throw new Error('worker died');
        },
        finish: async () => ({ white: target }),
      }),
    };
    await expect(
      streamLichessPersonalGames({
        book: target, gate: new LichessRequestGate(), indexer: failing, fetchFn: (async () => new Response(body)) as unknown as typeof fetch,
      }),
    ).rejects.toThrow('worker died');
    expect(cancelled).toBe(true);
  });

  it('records the time controls a book was built from', async () => {
    const target = book();
    await streamLichessPersonalGames({
      book: target, gate: new LichessRequestGate(), speeds: ['rapid', 'blitz'],
      fetchFn: (async () => new Response(LINES[0])) as unknown as typeof fetch,
    });
    expect(target.indexFilters).toEqual({ speeds: ['blitz', 'rapid'] });
    expect(sameIndexFilters(target, { speeds: ['rapid', 'blitz'] })).toBe(true);
    expect(sameIndexFilters(target, {})).toBe(false);
    expect(sameIndexFilters(book(), {})).toBe(true);
  });
});

describe('Chess.com archives', () => {
  const pgn = '[White "Hero"]\n[Black "X"]\n[Result "1-0"]\n\n1. e4 {[%clk 0:01:00]} 1... e5 2. Nf3 1-0';
  const month = (ym: string, games = 1) => ({
    games: Array.from({ length: games }, (_, i) => ({
      url: `https://www.chess.com/game/live/${ym.replace('/', '')}${i}`, rules: 'chess', pgn, end_time: Date.parse(`${ym.replace('/', '-')}-05`) / 1000,
      white: { username: 'hero', rating: 1500, result: 'win' }, black: { username: 'x', rating: 1500, result: 'resigned' },
    })),
  });
  const site = (months: string[], fail?: string) => {
    let running = 0;
    const log: string[] = [];
    const fetchFn = (async (url: string) => {
      running += 1;
      if (running > 1) throw new Error('two requests at once');
      await new Promise((r) => setTimeout(r, 1));
      running -= 1;
      if (url.endsWith('/archives')) {
        return new Response(JSON.stringify({ archives: months.map((m) => `https://api.chess.com/pub/player/hero/games/${m}`) }));
      }
      const ym = url.slice(-7);
      log.push(ym);
      if (ym === fail) return new Response('', { status: 500 });
      return new Response(JSON.stringify(month(ym)));
    }) as unknown as typeof fetch;
    return { fetchFn, log };
  };
  const run = (target: PersonalBook, fetchFn: typeof fetch, now: string) =>
    streamChessComArchives({ book: target, fetchFn, sleepFn: async () => undefined, now: new Date(now) });

  it('goes newest to oldest, one at a time, across a year border, and never seals the running month', async () => {
    const target = book('chesscom');
    const months = ['2025/11', '2025/12', '2026/01'];
    const first = site(months);
    await run(target, first.fetchFn, '2026-01-31T23:59:59.999Z');
    expect(first.log).toEqual(['2026/01', '2025/12', '2025/11']);
    expect([...target.sealedArchiveMonths].sort()).toEqual(['2025/11', '2025/12']);

    const second = site([...months, '2026/02']);
    await run(target, second.fetchFn, '2026-02-01T00:00:00.000Z');
    expect(second.log).toEqual(['2026/02', '2026/01']); // January once more, then it is final
    expect([...target.sealedArchiveMonths].sort()).toEqual(months);
    expect(target.totalGamesIndexed).toBe(4);
  });

  it('an interrupted download continues where it stopped, without counting anything twice', async () => {
    const target = book('chesscom');
    const months = ['2025/10', '2025/11', '2025/12'];
    await expect(run(target, site(months, '2025/10').fetchFn, '2026-03-10T00:00:00Z')).rejects.toThrow('HTTP 500');
    expect(target.sealedArchiveMonths.sort()).toEqual(['2025/11', '2025/12']);
    const again = site(months);
    await run(target, again.fetchFn, '2026-03-10T00:00:00Z');
    expect(again.log).toEqual(['2025/10']);
    expect(target.totalGamesIndexed).toBe(3);
  });
});
