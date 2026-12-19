/** Downloads in My Games that stop halfway or change their filters, against the in-memory database. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { streamChessComArchives, streamLichessPersonalGames } from '../../core/personalBookEngine';
import { createEmptyPersonalBook } from '../../core/personalBookEngine';
import { compilePgnToRepertoire } from '../../core/pgnCompiler';
import type { DualPersonalBooks } from '../../core/personalBookEngine';
import { db, getPersonalBook, savePersonalBook } from '../../db';
import { PersonalBookStudio } from './PersonalBookStudio';
import type { PersonalBookStudioProps } from './PersonalBookStudio';

beforeEach(async () => {
  await db.personalBooks.clear();
  localStorage.clear();
});
afterEach(cleanup);

const signals: Array<AbortSignal | undefined> = [];
const explorerQueue = {
  enqueue: ({ signal }: { signal?: AbortSignal }) => {
    signals.push(signal);
    return new Promise(() => {});
  },
} as never;

function studio(props: Partial<PersonalBookStudioProps>) {
  render(
    <PersonalBookStudio
      activeRepertoire={compilePgnToRepertoire('1. e4 *', 'R', 'w')}
      onInjectAndDrill={vi.fn()}
      explorerQueue={explorerQueue}
      scanTasksFn={vi.fn(async () => [])}
      {...props}
    />,
  );
}
const start = (platform: 'chesscom' | 'lichess') => {
  fireEvent.change(screen.getByTestId(`${platform}-username-input`), { target: { value: 'Hero' } });
  fireEvent.click(screen.getByRole('button', { name: /Stream Full History/ }));
};

describe('an interrupted Chess.com download', () => {
  const interrupted = (games: number) =>
    vi.fn(async (opts: Parameters<typeof streamChessComArchives>[0]) => {
      const { white } = opts.book as DualPersonalBooks;
      white!.totalGamesIndexed = games;
      if (games > 0) white!.sealedArchiveMonths.push('2026/01');
      throw new Error('HTTP 500');
    });

  it('keeps the finished months', async () => {
    studio({ streamChessComFn: interrupted(12) });
    start('chesscom');
    await waitFor(() => expect(document.body.textContent).toContain('HTTP 500'));
    const saved = await getPersonalBook('chesscom', 'hero', 'w');
    expect(saved).toMatchObject({ totalGamesIndexed: 12, sealedArchiveMonths: ['2026/01'] });
    expect(await getPersonalBook('chesscom', 'hero', 'b')).toBeUndefined();
  });

  it('stores nothing for a player who was not found', async () => {
    studio({ streamChessComFn: interrupted(0) });
    start('chesscom');
    await waitFor(() => expect(document.body.textContent).toContain('HTTP 500'));
    expect(await db.personalBooks.count()).toBe(0);
  });
});

describe('Lichess time controls', () => {
  const stream = () =>
    vi.fn(async (opts: Parameters<typeof streamLichessPersonalGames>[0]) => opts.book);
  const stored = async (speeds?: string[]) => {
    const book = createEmptyPersonalBook({ username: 'Hero', platform: 'lichess', color: 'w', lastSyncedTimestampMs: 900 });
    await savePersonalBook({ ...book, totalGamesIndexed: 50, ...(speeds ? { indexFilters: { speeds } } : {}) });
  };
  const bookSentTo = (fn: ReturnType<typeof stream>) => (fn.mock.calls[0]![0].book as DualPersonalBooks).white!;

  it('continues a book with the same selection', async () => {
    await stored();
    const fn = stream();
    studio({ streamLichessFn: fn });
    start('lichess');
    await waitFor(() => expect(fn).toHaveBeenCalled());
    expect(bookSentTo(fn)).toMatchObject({ totalGamesIndexed: 50, lastSyncedTimestampMs: 900 });
    expect(fn.mock.calls[0]![0].speeds).toBeUndefined();
  });

  it('starts over when the selection changed: older games of an added time control would stay missing', async () => {
    await stored(['blitz']);
    const fn = stream();
    studio({ streamLichessFn: fn });
    start('lichess');
    await waitFor(() => expect(fn).toHaveBeenCalled());
    expect(bookSentTo(fn)).toMatchObject({ totalGamesIndexed: 0, lastSyncedTimestampMs: 0 });
  });

  it('a failed restart does not replace the complete older book', async () => {
    await stored(['blitz']);
    const fn = vi.fn(async (opts: Parameters<typeof streamLichessPersonalGames>[0]) => {
      (opts.book as DualPersonalBooks).white!.totalGamesIndexed = 3;
      throw new Error('connection lost');
    });
    studio({ streamLichessFn: fn });
    start('lichess');
    await waitFor(() => expect(document.body.textContent).toContain('connection lost'));
    expect((await getPersonalBook('lichess', 'hero', 'w'))!.totalGamesIndexed).toBe(50);
  });
});

it('withdraws the explorer request of a position that is no longer shown', () => {
  signals.length = 0;
  studio({});
  expect(signals.at(-1)!.aborted).toBe(false);
  cleanup();
  expect(signals.at(-1)!.aborted).toBe(true);
});
