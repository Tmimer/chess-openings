import { describe, expect, it } from 'vitest';
import { LichessRateLimitError, LichessRequestGate } from '../../src/core/lichessGate';
import { LichessExplorerQueue } from '../../src/core/lichessAutoBuilder';
import { fetchLichessStudy } from '../../src/core/studyImport';

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Gate on a fake clock: sleeping moves the clock, and `during` runs while somebody sleeps. */
function clockGate(during: (sleepNo: number, gate: LichessRequestGate) => void = () => {}) {
  let now = 1_000_000;
  const sleeps: number[] = [];
  const gate: LichessRequestGate = new LichessRequestGate({
    now: () => now,
    sleepFn: async (ms) => {
      sleeps.push(ms);
      during(sleeps.length, gate);
      now += ms;
    },
  });
  return { gate, sleeps, time: () => now };
}

describe('LichessRequestGate', () => {
  it('runs one task at a time in call order, however many callers check in at once', async () => {
    const gate = new LichessRequestGate();
    let running = 0;
    let peak = 0;
    const order: number[] = [];
    const fetchFn = (async (url: string) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, Math.random() * 3));
      running -= 1;
      order.push(Number(url));
      if (Number(url) % 5 === 3) throw new TypeError('network');
      return new Response('ok');
    }) as unknown as typeof fetch;
    await Promise.allSettled(Array.from({ length: 25 }, (_, i) => gate.fetch(String(i), {}, { fetchFn })));
    expect(peak).toBe(1);
    expect(order).toEqual(Array.from({ length: 25 }, (_, i) => i));
  });

  it('waits out a cooldown that was extended while it was already waiting', async () => {
    // The server proxy reports a longer limit while the first wait is running.
    const { gate, sleeps, time } = clockGate((sleepNo, g) => {
      if (sleepNo === 1) g.noteRateLimited(300_000);
    });
    gate.noteRateLimited(60_000);
    const start = time();
    let sentAt = 0;
    await gate.fetch('x', {}, {
      fetchFn: (async () => {
        sentAt = time();
        return new Response('ok');
      }) as unknown as typeof fetch,
    });
    expect(sentAt - start).toBe(300_000);
    expect(sleeps).toEqual([60_000, 240_000]);
    expect(gate.cooldownRemainingMs).toBe(0);
  });

  it('keeps an extension that arrives during a retry wait', async () => {
    const { gate, time } = clockGate((sleepNo, g) => {
      if (sleepNo === 1) g.noteRateLimited(120_000);
    });
    const start = time();
    const sent: number[] = [];
    await gate.fetch('x', {}, {
      maxRetries: 1,
      fetchFn: (async () => {
        sent.push(time() - start);
        return new Response('', { status: sent.length === 1 ? 429 : 200 });
      }) as unknown as typeof fetch,
    });
    expect(sent).toEqual([0, 120_000]);
  });

  it('holds back every caller after a 429, also those that were queued before it', async () => {
    const { gate, time } = clockGate();
    const start = time();
    const sent: number[] = [];
    const fetchFn = (async () => {
      sent.push(time() - start);
      return new Response('', { status: sent.length === 1 ? 429 : 200 });
    }) as unknown as typeof fetch;
    const results = await Promise.allSettled([1, 2, 3].map((n) => gate.fetch(String(n), {}, { fetchFn })));
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    expect((results[0] as PromiseRejectedResult).reason).toBeInstanceOf(LichessRateLimitError);
    expect(sent).toEqual([0, 60_000, 60_000]);
  });

  it('an aborted caller is released at once, never sends its request and does not hold up the line', async () => {
    const gate = new LichessRequestGate();
    let release!: () => void;
    const blocker = gate.run(() => new Promise<void>((r) => (release = r)));
    const sent: string[] = [];
    const fetchFn = (async (url: string) => {
      sent.push(url);
      return new Response('ok');
    }) as unknown as typeof fetch;
    const controller = new AbortController();
    const aborted = gate.fetch('aborted', {}, { fetchFn, signal: controller.signal });
    const later = gate.fetch('later', {}, { fetchFn });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' }); // while the line is still blocked
    release();
    await Promise.all([blocker, later]);
    expect(sent).toEqual(['later']);
  });

  it('the explorer queue gives up its place in line when aborted', async () => {
    const gate = new LichessRequestGate();
    let release!: () => void;
    const blocker = gate.run(() => new Promise<void>((r) => (release = r)));
    const cache = { get: () => undefined, set: () => undefined };
    const queue = new LichessExplorerQueue({ gate, cache, fetchFn: (async () => new Response('{}')) as unknown as typeof fetch });
    const controller = new AbortController();
    const asked = queue.enqueue({ fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -', signal: controller.signal });
    await tick();
    controller.abort();
    await expect(asked).rejects.toMatchObject({ name: 'AbortError' });
    release();
    await blocker;
  });

  it('a study download keeps its turn until the whole body has arrived', async () => {
    const gate = new LichessRequestGate();
    const events: string[] = [];
    let finishBody!: () => void;
    const fetchFn = (async (url: string) => {
      if (url.startsWith('/api/')) throw new TypeError('no backend');
      events.push('study started');
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('[Event "S: 1"]\n\n1. e4 '));
            finishBody = () => {
              controller.enqueue(new TextEncoder().encode('e5 *'));
              events.push('study finished');
              controller.close();
            };
          },
        }),
      );
    }) as unknown as typeof fetch;

    const study = fetchLichessStudy('j43moXo6', { gate, fetchFn });
    await tick();
    const next = gate.run(async () => void events.push('next request'));
    await tick();
    expect(events).toEqual(['study started']);
    finishBody();
    expect((await study).pgn).toBe('[Event "S: 1"]\n\n1. e4 e5 *');
    await next;
    expect(events).toEqual(['study started', 'study finished', 'next request']);
  });
});
