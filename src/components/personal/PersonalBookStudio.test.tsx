import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Chess } from 'chess.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import {
  DexieExplorerCache,
  LICHESS_OAUTH_CREATE_URL,
  LICHESS_TOKEN_STORAGE_KEY,
  LichessExplorerQueue,
  setLichessToken,
} from '../../core/lichessAutoBuilder';
import type { LichessExplorerResponse } from '../../core/lichessAutoBuilder';
import { STANDARD_START_FEN, normalizeFen } from '../../core/pgnCompiler';
import { createEmptyPersonalBook } from '../../core/personalBookEngine';
import { StockfishUciBridge } from '../../core/stockfishDiffEngine';
import type {
  PersonalBook,
  Repertoire,
  RepertoireInsightTask,
  RepertoireNode,
} from '../../core/types';
import { db, getPersonalBook, savePersonalBook } from '../../db';
import { PersonalBookStudio } from './PersonalBookStudio';

let cacheSeq = 0;

function jsonResponse(payload: LichessExplorerResponse, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeMockExplorerQueue(
  fixtures: Record<string, LichessExplorerResponse>,
  requestedUrls?: string[],
): LichessExplorerQueue {
  return new LichessExplorerQueue({
    cache: new DexieExplorerCache(`personal-test-explorer-${++cacheSeq}`),
    fetchFn: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls?.push(url);
      const parsed = new URL(url);
      const fenParam = parsed.searchParams.get('fen') ?? '';
      const normFen = normalizeFen(fenParam);
      const match = fixtures[normFen] ?? { white: 0, draws: 0, black: 0, moves: [] };
      return jsonResponse(match);
    },
  });
}

function makeWhiteRepertoire(): Repertoire {
  const rootFen = normalizeFen(STANDARD_START_FEN);
  return {
    id: 'rep-white-custom',
    name: 'White e4 Attack',
    color: 'w',
    rootFen,
    nodes: {
      [rootFen]: {
        fen: rootFen,
        turn: 'w',
        edges: [],
      },
    },
    updatedAt: 1_700_000_000_000,
  };
}

function fenAfterMoves(movesSan: string[]) {
  const chess = new Chess();
  for (const san of movesSan) {
    chess.move(san);
  }
  return normalizeFen(chess.fen());
}

function makeSamplePersonalBook(): PersonalBook {
  const rootFen = normalizeFen(STANDARD_START_FEN);
  const e4Fen = fenAfterMoves(['e4']);
  const d4Fen = fenAfterMoves(['d4']);
  const c5Fen = fenAfterMoves(['e4', 'c5']);

  const book = createEmptyPersonalBook({
    id: 'chesscom:hikaru:w',
    username: 'Hikaru',
    platform: 'chesscom',
    color: 'w',
    sealedArchiveMonths: ['2025/01', '2025/02', '2026/09'],
    lastSyncedTimestampMs: 1_790_000_000_000,
  });
  book.totalGamesIndexed = 420;
  book.nodes[rootFen] = {
    fen: rootFen,
    turn: 'w',
    totalGames: 420,
    wins: 240,
    draws: 60,
    losses: 120,
    playerMoves: {
      e2e4: {
        uci: 'e2e4',
        san: 'e4',
        nextFen: e4Fen,
        games: 300,
        wins: 180,
        draws: 45,
        losses: 75,
        lastPlayedMs: 1_790_000_000_000,
        avgOpponentRating: 2140,
      },
      d2d4: {
        uci: 'd2d4',
        san: 'd4',
        nextFen: d4Fen,
        games: 120,
        wins: 60,
        draws: 15,
        losses: 45,
        lastPlayedMs: 1_785_000_000_000,
        avgOpponentRating: 2110,
      },
    },
    opponentMoves: {},
  };
  book.nodes[e4Fen] = {
    fen: e4Fen,
    turn: 'b',
    totalGames: 300,
    wins: 180,
    draws: 45,
    losses: 75,
    playerMoves: {},
    opponentMoves: {
      c7c5: {
        uci: 'c7c5',
        san: 'c5',
        nextFen: c5Fen,
        games: 150,
        wins: 85,
        draws: 20,
        losses: 45,
        lastPlayedMs: 1_790_000_000_000,
        avgOpponentRating: 2150,
      },
    },
  };
  return book;
}

describe('PersonalBookStudio', () => {
  beforeEach(async () => {
    await db.repertoires.clear();
    await db.explorerCache.clear();
    await db.personalBooks.clear();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('streams Chess.com full history with progress bar, persists PersonalBook in Dexie, and scans tasks', async () => {
    const sampleBook = makeSamplePersonalBook();
    const rootFen = normalizeFen(STANDARD_START_FEN);
    const e4c5Fen = fenAfterMoves(['e4', 'c5']);

    const tasks: RepertoireInsightTask[] = [
      {
        id: 'task-leak-1',
        type: 'win-rate-leak',
        fen: e4c5Fen,
        moveHistorySan: ['e4', 'c5'],
        gamesReached: 150,
        userCurrentMoveSan: 'c3',
        userWinRate: 0.36,
        recommendedMoveUci: 'd2d4',
        recommendedMoveSan: 'd4',
        lichessWinRate: 0.57,
        venomScore: 84,
        sharpnessIndex: 79,
        opponentCliffCp: 115,
        evalDropCp: 12,
      },
      {
        id: 'task-dry-1',
        type: 'dry-habit-upgrade',
        fen: e4c5Fen,
        moveHistorySan: ['e4', 'c5'],
        gamesReached: 80,
        userCurrentMoveSan: 'Nf3',
        userWinRate: 0.49,
        recommendedMoveUci: 'b2b4',
        recommendedMoveSan: 'b4',
        lichessWinRate: 0.59,
        venomScore: 88,
        sharpnessIndex: 91,
        opponentCliffCp: 145,
        evalDropCp: 18,
      },
      {
        id: 'task-punish-1',
        type: 'unpunished-opponent-mistake',
        fen: fenAfterMoves(['e4', 'e5', 'Nf3', 'f6']),
        moveHistorySan: ['e4', 'e5', 'Nf3', 'f6'],
        gamesReached: 24,
        userCurrentMoveSan: 'Bc4',
        userWinRate: 0.52,
        recommendedMoveUci: 'f3e5',
        recommendedMoveSan: 'Nxe5',
        lichessWinRate: 0.72,
        venomScore: 95,
        sharpnessIndex: 96,
        opponentCliffCp: 240,
        evalDropCp: 0,
      },
    ];

    const explorerUrls: string[] = [];
    const explorerQueue = makeMockExplorerQueue(
      {
        [rootFen]: {
          white: 1000,
          draws: 500,
          black: 800,
          moves: [
            { uci: 'e2e4', san: 'e4', white: 600, draws: 250, black: 350 },
            { uci: 'd2d4', san: 'd4', white: 400, draws: 250, black: 450 },
          ],
        },
        [e4c5Fen]: {
          white: 500,
          draws: 200,
          black: 300,
          moves: [{ uci: 'd2d4', san: 'd4', white: 180, draws: 50, black: 70 }],
        },
      },
      explorerUrls,
    );

    const streamChessComSpy = vi.fn(async (opts) => {
      opts.onProgress?.({ monthsCompleted: 1, totalMonths: 4, gamesIndexed: 180 });
      opts.onProgress?.({ monthsCompleted: 4, totalMonths: 4, gamesIndexed: 420 });
      return sampleBook;
    });
    const scanTasksSpy = vi.fn(async () => tasks);

    render(
      <PersonalBookStudio
        activeRepertoire={makeWhiteRepertoire()}
        onInjectAndDrill={vi.fn()}
        explorerQueue={explorerQueue}
        streamChessComFn={streamChessComSpy}
        scanTasksFn={scanTasksSpy}
      />,
    );

    // Fill Chess.com username & verify controls exist
    fireEvent.change(screen.getByTestId('chesscom-username-input'), {
      target: { value: 'Hikaru' },
    });
    expect(screen.getByTestId('color-toggle-w').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('tc-blitz').getAttribute('aria-pressed')).toBe('true');

    // Click Stream Full History
    fireEvent.click(screen.getByTestId('stream-history-btn'));

    await waitFor(() => {
      expect(streamChessComSpy).toHaveBeenCalledTimes(1);
      expect(scanTasksSpy).toHaveBeenCalledTimes(1);
    });

    // Progress bar & summary text rendered cleanly
    expect(screen.getByTestId('indexing-progress-bar').getAttribute('aria-valuenow')).toBe('100');
    expect(screen.getByTestId('indexing-progress-text').textContent).toContain('420 games processed');
    expect(screen.getByTestId('indexing-progress-text').textContent).toContain(
      '3 historical months cached',
    );

    // Saved to Dexie personalBooks table
    const persisted = await getPersonalBook('chesscom', 'Hikaru', 'w');
    expect(persisted?.totalGamesIndexed).toBe(420);
    expect(persisted?.sealedArchiveMonths).toEqual(['2025/01', '2025/02', '2026/09']);

    // One stream pass targets both colors, and both books are persisted.
    const streamedBook = (streamChessComSpy.mock.calls[0]![0] as { book: { white?: PersonalBook; black?: PersonalBook } })
      .book;
    expect(streamedBook.white?.color).toBe('w');
    expect(streamedBook.black?.color).toBe('b');
    expect(await getPersonalBook('chesscom', 'Hikaru', 'b')).toBeDefined();

    // Side-by-side Personal Explorer + Lichess 2000-2200 stats + Venom score
    await waitFor(() => {
      expect(screen.getByTestId('explorer-row-e2e4').textContent).toContain('300');
      expect(screen.getByTestId('explorer-row-e2e4').textContent).toContain('60% / 15% / 25%');
      expect(screen.getByTestId('explorer-row-e2e4').textContent).toContain('50% W');
      expect(screen.getByTestId('venom-score-e2e4')).toBeDefined();
    });

    // Navigate into 1. e4 in the interactive Personal OpeningTree Explorer
    const e4Button = screen.getByTestId('explorer-row-e2e4').querySelector('button');
    expect(e4Button).not.toBeNull();
    fireEvent.click(e4Button!);
    await waitFor(() => {
      expect(screen.getByTestId('explorer-breadcrumbs').textContent).toContain('e4');
      expect(screen.getByTestId('explorer-row-c7c5').textContent).toContain('150');
    });
    fireEvent.click(screen.getByTestId('explorer-back-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('explorer-breadcrumbs').textContent).not.toContain('e4');
    });

    // Verify Lichess Explorer queries specify ratings=2000,2200
    expect(explorerUrls.some((u) => u.includes('ratings=2000%2C2200') || u.includes('ratings=2000,2200'))).toBe(
      true,
    );

    // Filter tasks UI
    expect(screen.getAllByTestId('insight-task-card')).toHaveLength(3);
    fireEvent.click(screen.getByTestId('task-filter-win-rate-leak'));
    expect(screen.getAllByTestId('insight-task-card')).toHaveLength(1);
    expect(screen.getByTestId('insight-task-card').textContent).toContain('Win-Rate Leak');

    fireEvent.click(screen.getByTestId('task-filter-dry-habit-upgrade'));
    expect(screen.getAllByTestId('insight-task-card')).toHaveLength(1);
    expect(screen.getByTestId('insight-task-card').textContent).toContain('Replace Dry Move');

    fireEvent.click(screen.getByTestId('task-filter-unpunished-opponent-mistake'));
    expect(screen.getAllByTestId('insight-task-card')).toHaveLength(1);
    expect(screen.getByTestId('insight-task-card').textContent).toContain('Missed Punishment');

    fireEvent.click(screen.getByTestId('task-filter-all'));
    expect(screen.getAllByTestId('insight-task-card')).toHaveLength(3);
  });

  it('previews a Venom task on board and 1-click injects branch + Stockfish continuation to start FSRS drill', async () => {
    const sampleBook = makeSamplePersonalBook();
    await savePersonalBook(sampleBook);

    const e4c5Fen = fenAfterMoves(['e4', 'c5']);
    const afterD4Fen = fenAfterMoves(['e4', 'c5', 'd4']);

    const leakTask: RepertoireInsightTask = {
      id: 'task-smith-morra',
      type: 'win-rate-leak',
      fen: e4c5Fen,
      moveHistorySan: ['e4', 'c5'],
      gamesReached: 150,
      userCurrentMoveSan: 'c3',
      userWinRate: 0.36,
      recommendedMoveUci: 'd2d4',
      recommendedMoveSan: 'd4',
      lichessWinRate: 0.58,
      venomScore: 86,
      sharpnessIndex: 82,
      opponentCliffCp: 120,
      evalDropCp: 15,
    };

    const explorerQueue = makeMockExplorerQueue({
      [normalizeFen(STANDARD_START_FEN)]: { white: 100, draws: 50, black: 50, moves: [] },
    });

    const mockBridge = {
      evaluatePosition: vi.fn(async () => ({
        bestMoveUci: 'c5d4',
        scoreCp: 22,
        pv: ['c5d4', 'c2c3', 'd4c3'],
        lines: [{ multipv: 1, scoreCp: 22, pv: ['c5d4', 'c2c3', 'd4c3'] }],
      })),
    } as unknown as StockfishUciBridge;

    const scanTasksSpy = vi.fn(async () => [leakTask]);
    const onInjectAndDrillSpy = vi.fn();

    render(
      <PersonalBookStudio
        activeRepertoire={makeWhiteRepertoire()}
        onInjectAndDrill={onInjectAndDrillSpy}
        explorerQueue={explorerQueue}
        stockfishBridge={mockBridge}
        scanTasksFn={scanTasksSpy}
      />,
    );

    // Wait for auto-loaded Dexie PersonalBook and click Rescan Leaks
    await waitFor(() => {
      const input = screen.getByTestId('chesscom-username-input') as HTMLInputElement;
      expect(input.value).toBe('Hikaru');
      expect(screen.getByTestId('rescan-tasks-btn')).toBeDefined();
    });

    fireEvent.click(screen.getByTestId('rescan-tasks-btn'));

    await waitFor(() => {
      expect(screen.getAllByTestId('insight-task-card')).toHaveLength(1);
    });

    // Verify Preview on Board button
    fireEvent.click(screen.getByTestId('preview-task-btn'));
    expect(screen.getByTestId('active-preview-banner').textContent).toContain('d4');
    expect(screen.getByTestId('explorer-breadcrumbs').textContent).toContain('c5');

    // Click 1-Click Inject into Repertoire & Drill Now
    await act(async () => {
      fireEvent.click(screen.getByTestId('inject-drill-btn'));
    });

    await waitFor(() => {
      expect(onInjectAndDrillSpy).toHaveBeenCalledTimes(1);
    });

    const [updatedRep, drillNodes, focusFen] = onInjectAndDrillSpy.mock.calls[0] as [
      Repertoire,
      RepertoireNode[],
      string,
    ];

    expect(focusFen).toBe(e4c5Fen);

    // Recommended sideline edge added at e4c5Fen
    const branchNode = updatedRep.nodes[e4c5Fen];
    expect(branchNode).toBeDefined();
    expect(branchNode?.edges.some((e) => e.uci === 'd2d4' && e.san === 'd4')).toBe(true);
    expect(branchNode?.card).toBeDefined();

    // Stockfish PV continuation (1.e4 c5 2.d4 cxd4 3.c3 dxc3) added with FSRS card on user turns
    const afterCxd4Fen = fenAfterMoves(['e4', 'c5', 'd4', 'cxd4']);
    expect(updatedRep.nodes[afterD4Fen]?.edges.some((e) => e.uci === 'c5d4')).toBe(true);
    expect(updatedRep.nodes[afterCxd4Fen]?.edges.some((e) => e.uci === 'c2c3')).toBe(true);
    expect(updatedRep.nodes[afterCxd4Fen]?.card).toBeDefined();

    // Drill nodes include both task.fen and continuation user node
    expect(drillNodes.map((n) => n.fen)).toEqual([e4c5Fen, afterCxd4Fen]);
  });

  describe('1-Click Inject color safety', () => {
    function makeBlackRepertoire(): Repertoire {
      const rootFen = normalizeFen(STANDARD_START_FEN);
      return {
        id: 'rep-black-najdorf',
        name: 'Black Najdorf',
        color: 'b',
        rootFen,
        nodes: { [rootFen]: { fen: rootFen, turn: 'w', edges: [] } },
        updatedAt: 1_700_000_000_000,
      };
    }

    const leakTask: RepertoireInsightTask = {
      id: 'task-white-leak',
      type: 'win-rate-leak',
      fen: fenAfterMoves(['e4', 'c5']),
      moveHistorySan: ['e4', 'c5'],
      gamesReached: 150,
      userCurrentMoveSan: 'c3',
      userWinRate: 0.36,
      recommendedMoveUci: 'g1f3',
      recommendedMoveSan: 'Nf3',
      lichessWinRate: 0.55,
      venomScore: 70,
      sharpnessIndex: 60,
      opponentCliffCp: 90,
      evalDropCp: 0,
    };

    const mockBridge = {
      evaluatePosition: vi.fn(async () => ({ bestMoveUci: 'd7d6', scoreCp: 30, pv: ['d7d6'], lines: [] })),
    } as unknown as StockfishUciBridge;

    async function scanWhiteTasksWhileBlackActive(repertoires: Repertoire[]) {
      await savePersonalBook(makeSamplePersonalBook()); // White book
      const onInject = vi.fn();
      render(
        <PersonalBookStudio
          activeRepertoire={makeBlackRepertoire()}
          repertoires={repertoires}
          onInjectAndDrill={onInject}
          explorerQueue={makeMockExplorerQueue({})}
          stockfishBridge={mockBridge}
          scanTasksFn={vi.fn(async () => [leakTask])}
        />,
      );
      // The user switches the Studio to their White games while a Black repertoire is active.
      fireEvent.click(screen.getByTestId('color-toggle-w'));
      await waitFor(() => {
        expect((screen.getByTestId('chesscom-username-input') as HTMLInputElement).value).toBe('Hikaru');
        expect(screen.getByTestId('rescan-tasks-btn')).toBeDefined();
      });
      fireEvent.click(screen.getByTestId('rescan-tasks-btn'));
      await waitFor(() => expect(screen.getAllByTestId('insight-task-card')).toHaveLength(1));
      return onInject;
    }

    it('injects White tasks into a White repertoire, never the active Black one', async () => {
      const white = makeWhiteRepertoire();
      const onInject = await scanWhiteTasksWhileBlackActive([makeBlackRepertoire(), white]);

      expect(screen.getByTestId('inject-color-notice').textContent).toContain('Black Najdorf');
      const select = screen.getByTestId('inject-target-select') as HTMLSelectElement;
      expect(select.value).toBe(white.id);
      expect([...select.options].map((o) => o.textContent)).not.toContain('Black Najdorf (active)');

      await act(async () => {
        fireEvent.click(screen.getByTestId('inject-drill-btn'));
      });
      await waitFor(() => expect(onInject).toHaveBeenCalledTimes(1));
      const [updatedRep] = onInject.mock.calls[0] as [Repertoire];
      expect(updatedRep.id).toBe(white.id);
      expect(updatedRep.color).toBe('w');
      expect(updatedRep.nodes[leakTask.fen]?.edges.some((e) => e.uci === 'g1f3')).toBe(true);
    });

    it('creates a new White repertoire when no White repertoire exists', async () => {
      const onInject = await scanWhiteTasksWhileBlackActive([makeBlackRepertoire()]);
      expect((screen.getByTestId('inject-target-select') as HTMLSelectElement).value).toBe('__new__');

      await act(async () => {
        fireEvent.click(screen.getByTestId('inject-drill-btn'));
      });
      await waitFor(() => expect(onInject).toHaveBeenCalledTimes(1));
      const [updatedRep] = onInject.mock.calls[0] as [Repertoire];
      expect(updatedRep.color).toBe('w');
      expect(updatedRep.id).not.toBe('rep-black-najdorf');
      expect(updatedRep.name).toBe('My White Venom Upgrades');
    });
  });

  it('wires the "My Games & Leaks" tab inside App.tsx and toggles back cleanly', async () => {
    render(<App />);

    const myGamesTab = await screen.findByTestId('my-games-leaks-tab');
    expect(myGamesTab.textContent).toContain('My Games & Leaks');

    fireEvent.click(myGamesTab);
    expect(await screen.findByTestId('personal-book-studio')).toBeDefined();

    fireEvent.click(screen.getByTestId('drill-workspace-tab'));
    await waitFor(() => {
      expect(screen.queryByTestId('personal-book-studio')).toBeNull();
    });
  });

  it('saves Lichess API token and renders Stockfish + Personal Book fallback when Explorer returns 401', async () => {
    setLichessToken('');
    try {
      const queue401 = new LichessExplorerQueue({
        cache: new DexieExplorerCache(`personal-401-${++cacheSeq}`),
        fetchFn: async () => new Response('Unauthorized', { status: 401 }),
      });

      const activeRep: Repertoire = {
        id: 'rep-personal-401',
        name: 'Test Rep',
        color: 'w',
        rootFen: normalizeFen(STANDARD_START_FEN),
        nodes: {},
        updatedAt: Date.now(),
      };

      const book = createEmptyPersonalBook({
        username: 'Hero',
        platform: 'chesscom',
        color: 'w',
      });
      const rootFen = normalizeFen(STANDARD_START_FEN);
      const afterE4 = fenAfterMoves(['e4']);
      book.totalGamesIndexed = 10;
      book.nodes[rootFen] = {
        fen: rootFen,
        turn: 'w',
        totalGames: 10,
        wins: 4,
        draws: 2,
        losses: 4,
        playerMoves: {
          e2e4: {
            uci: 'e2e4',
            san: 'e4',
            nextFen: afterE4,
            games: 10,
            wins: 4,
            draws: 2,
            losses: 4,
            avgOpponentRating: 1850,
            lastPlayedMs: 1_750_000_000_000,
          },
        },
        opponentMoves: {},
      };
      await savePersonalBook(book);

      render(
        <PersonalBookStudio
          activeRepertoire={activeRep}
          onInjectAndDrill={vi.fn()}
          explorerQueue={queue401}
        />,
      );

      // Displays fallback banner + token input link cleanly after 401
      await waitFor(
        () => {
          expect(screen.getByTestId('lichess-fallback-badge')).toBeDefined();
        },
        { timeout: 20_000 },
      );
      const createLink = screen.getByTestId('lichess-token-create-link') as HTMLAnchorElement;
      expect(createLink.href).toBe(LICHESS_OAUTH_CREATE_URL);

      // Personal + Stockfish fallback rows populate Explorer without crashing
      await waitFor(
        () => {
          expect(screen.getByTestId('explorer-row-e2e4')).toBeDefined();
        },
        { timeout: 20_000 },
      );

      // Saving a token stores it in localStorage and flips Auth Status Pill to Authenticated
      fireEvent.change(screen.getByTestId('lichess-token-input'), {
        target: { value: 'lip_personal_studio_tok' },
      });
      fireEvent.click(screen.getByTestId('save-lichess-token-btn'));
      expect(localStorage.getItem(LICHESS_TOKEN_STORAGE_KEY)).toBe('lip_personal_studio_tok');

      // Date Range, Min Rating & Min Games filter controls render and filter rows cleanly
      expect(screen.getByTestId('personal-date-range-group')).toBeDefined();
      fireEvent.click(screen.getByTestId('date-range-6m'));
      expect(screen.getByTestId('date-range-6m').getAttribute('aria-checked')).toBe('true');
      fireEvent.change(screen.getByTestId('personal-min-rating-select'), {
        target: { value: '2000' },
      });
      fireEvent.change(screen.getByTestId('personal-min-games-select'), {
        target: { value: '20' },
      });
      expect(screen.queryByTestId('explorer-row-e2e4')).toBeNull();
    } finally {
      setLichessToken('');
    }
  });
});
