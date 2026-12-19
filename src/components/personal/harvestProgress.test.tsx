/** Downloads in My Games that stop halfway or change their filters, against the in-memory database. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { scanPersonalBookForVenomTasks, streamChessComArchives, streamLichessPersonalGames } from '../../core/personalBookEngine';
import { LichessAuthError } from '../../core/lichessToken';
import { createEmptyPersonalBook, indexGamesBatch } from '../../core/personalBookEngine';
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

describe('the leak scan after a download (E2E_BUGS.md P0-4)', () => {
  const downloaded = () =>
    vi.fn(async (opts: Parameters<typeof streamChessComArchives>[0]) => {
      (opts.book as DualPersonalBooks).white!.totalGamesIndexed = 12;
      return opts.book;
    });

  it('does not keep the download buttons locked, shows its progress, and can be stopped', async () => {
    let signal: AbortSignal | undefined;
    const scanTasksFn = vi.fn((...[, , , , options]: Parameters<typeof scanPersonalBookForVenomTasks>) => {
      signal = options!.signal;
      options!.onProgress!({ scanned: 3, total: 60, tasks: [] });
      return new Promise<never>((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    });
    studio({ streamChessComFn: downloaded(), scanTasksFn });
    start('chesscom');
    await waitFor(() => expect(screen.getByTestId('scan-progress').textContent).toContain('3 / 60 positions'));
    expect(screen.getByTestId('stream-history-btn').hasAttribute('disabled')).toBe(false);

    fireEvent.click(screen.getByTestId('cancel-scan-btn'));
    expect(signal!.aborted).toBe(true);
    await waitFor(() => expect(screen.queryByTestId('scan-progress')).toBeNull());
    expect(screen.queryByTestId('stream-error-banner')).toBeNull();
    expect(screen.getByTestId('rescan-tasks-btn').hasAttribute('disabled')).toBe(false);
  });

  it('ends when the view is left', async () => {
    let signal: AbortSignal | undefined;
    const scanTasksFn = vi.fn((...[, , , , options]: Parameters<typeof scanPersonalBookForVenomTasks>) => {
      signal = options!.signal;
      return new Promise<never>(() => {});
    });
    studio({ streamChessComFn: downloaded(), scanTasksFn });
    start('chesscom');
    await waitFor(() => expect(signal).toBeDefined());
    cleanup();
    expect(signal!.aborted).toBe(true);
  });
});

describe('the date range (P1-6)', () => {
  const NOW = Date.parse('2026-12-19T10:00:00Z');
  const JUNE = Date.parse('2026-06-01T00:00:00Z');
  const anyStream = () => vi.fn(async (opts: { book: unknown }) => opts.book);

  it('limits what is downloaded, from both sites', async () => {
    const [chess, lichess] = [anyStream(), anyStream()];
    studio({ streamChessComFn: chess as never, streamLichessFn: lichess as never, now: () => NOW });
    fireEvent.click(screen.getByTestId('date-range-6m'));
    fireEvent.change(screen.getByTestId('lichess-username-input'), { target: { value: 'Hero' } });
    fireEvent.change(screen.getByTestId('chesscom-username-input'), { target: { value: 'Hero' } });
    fireEvent.click(screen.getByTestId('stream-history-btn'));
    await waitFor(() => expect(lichess).toHaveBeenCalled());
    expect(chess.mock.calls[0]![0]).toMatchObject({ minDateMs: JUNE });
    expect(lichess.mock.calls[0]![0]).toMatchObject({ minDateMs: JUNE });
  });

  it('starts Lichess over when games from before the first indexed one are wanted', async () => {
    const book = createEmptyPersonalBook({ username: 'Hero', platform: 'lichess', color: 'w', lastSyncedTimestampMs: NOW });
    await savePersonalBook({ ...book, totalGamesIndexed: 9, indexFilters: { minDateMs: JUNE } });
    const games = (fn: ReturnType<typeof anyStream>) => (fn.mock.calls[0]![0].book as DualPersonalBooks).white!.totalGamesIndexed;
    for (const [range, kept, minDateMs] of [['3m', 9, JUNE], ['1y', 0, Date.parse('2025-12-01T00:00:00Z')]] as const) {
      const fn = anyStream();
      studio({ streamLichessFn: fn as never, now: () => NOW });
      fireEvent.click(screen.getByTestId(`date-range-${range}`));
      fireEvent.change(screen.getByTestId('lichess-username-input'), { target: { value: 'Hero' } });
      fireEvent.click(screen.getByTestId('stream-history-btn'));
      await waitFor(() => expect(fn).toHaveBeenCalled());
      expect(games(fn)).toBe(kept);
      expect(fn.mock.calls[0]![0]).toMatchObject({ minDateMs });
      cleanup();
      await savePersonalBook({ ...book, totalGamesIndexed: 9, indexFilters: { minDateMs: JUNE } });
    }
  });

  it('changes the numbers on screen', async () => {
    const book = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
    const game = (date: string, moves: string) => `[White "Hero"]\n[Black "X"]\n[UTCDate "${date}"]\n[Result "1-0"]\n\n${moves} 1-0`;
    indexGamesBatch([game('2014.12.05', '1. e4 e5'), game('2015.01.05', '1. e4 c5'), game('2026.11.02', '1. e4 e5')], book);
    await savePersonalBook(book);
    studio({ now: () => NOW });
    await waitFor(() => expect(screen.getByTestId('position-summary-bar').textContent).toContain('3 personal games'));
    fireEvent.click(screen.getByTestId('date-range-3m'));
    expect(screen.getByTestId('position-summary-bar').textContent).toContain('1 personal games');
  });
});

describe('the reference column (P2-5)', () => {
  it('is named after the database whose numbers it shows', async () => {
    const queue = {
      enqueue: async ({ endpoint }: { endpoint: string }) => {
        if (endpoint === 'lichess') throw new LichessAuthError();
        return { white: 5, draws: 1, black: 4, moves: [{ uci: 'e2e4', san: 'e4', white: 5, draws: 1, black: 4 }] };
      },
    } as never;
    studio({ explorerQueue: queue });
    const table = screen.getByTestId('personal-explorer-table');
    await waitFor(() => expect(table.textContent).toContain('SF + Personal'));
    expect(table.textContent).toContain('estimated, no game data');
    fireEvent.click(screen.getByTestId('compare-db-masters'));
    await waitFor(() => expect(table.textContent).toContain('10 games'));
    expect(table.textContent).not.toContain('SF + Personal');
  });
});
