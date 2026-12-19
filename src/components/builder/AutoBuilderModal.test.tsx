import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyCard } from 'ts-fsrs';
import {
  DexieExplorerCache,
  LICHESS_OAUTH_CREATE_URL,
  LICHESS_TOKEN_STORAGE_KEY,
  LichessExplorerQueue,
  setLichessToken,
} from '../../core/lichessAutoBuilder';
import type { LichessExplorerResponse } from '../../core/lichessAutoBuilder';
import { createEmptyPersonalBook, indexGamesBatch } from '../../core/personalBookEngine';
import { compilePgnToRepertoire, normalizeFen, STANDARD_START_FEN } from '../../core/pgnCompiler';
import { fromFsrsCard } from '../../core/types';
import type { PersonalBook, Repertoire } from '../../core/types';
import { AutoBuilderModal } from './AutoBuilderModal';
import { OPENING_PRESETS } from './builderUtils';

afterEach(() => {
  cleanup();
});

const NOW = new Date('2026-04-10T12:00:00.000Z');

function jsonResponse(payload: LichessExplorerResponse, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let cacheSeq = 0;

function makeMockExplorerQueue(
  fixtures: Record<string, LichessExplorerResponse>,
  requestedUrls?: string[],
): LichessExplorerQueue {
  return new LichessExplorerQueue({
    cache: new DexieExplorerCache(`test-explorer-cache-${++cacheSeq}`),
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

describe('AutoBuilderModal', () => {
  it('validates all opening presets and applies preset/slider/rating/speed selections', async () => {
    for (const preset of OPENING_PRESETS) {
      expect(() => normalizeFen(preset.fen)).not.toThrow();
    }

    const onComplete = vi.fn();
    const buildBranchFn = vi.fn().mockResolvedValue({
      repertoire: {
        id: 'mock-rep',
        name: 'Sicilian Crusher',
        color: 'w',
        rootFen: normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -'),
        nodes: {
          [normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -')]: {
            fen: normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -'),
            turn: 'w',
            edges: [
              {
                uci: 'g1f3',
                san: 'Nf3',
                nextFen: normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq -'),
                nags: [],
                annotations: { arrows: [], circles: [] },
              },
            ],
          },
        },
        updatedAt: NOW.getTime(),
      } satisfies Repertoire,
      rootFen: normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -'),
      nodes: {},
      topCandidates: [],
    });

    render(
      <AutoBuilderModal
        open={true}
        onClose={vi.fn()}
        onComplete={onComplete}
        buildBranchFn={buildBranchFn}
        now={() => NOW}
      />,
    );

    // Default slider displays
    expect(screen.getByTestId('min-opponent-freq-value').textContent).toBe('5%');
    expect(screen.getByTestId('surprise-range-value').textContent).toBe('1.5% – 15%');
    expect(screen.getByTestId('max-eval-drop-value').textContent).toBe('35 cp');

    // Update name, preset, ratings, speeds, style, and sliders
    fireEvent.change(screen.getByLabelText('Repertoire Name'), { target: { value: 'Sicilian Crusher' } });
    fireEvent.change(screen.getByLabelText('Opening Preset'), { target: { value: 'sicilian' } });
    expect((screen.getByLabelText('Starting FEN') as HTMLInputElement).value).toBe(
      'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -',
    );

    fireEvent.click(screen.getByRole('button', { name: '2200' }));
    fireEvent.click(screen.getByRole('button', { name: '1800' })); // toggle off
    fireEvent.click(screen.getByRole('button', { name: 'classical' }));
    fireEvent.click(screen.getByRole('button', { name: /Sharp/i }));

    fireEvent.change(screen.getByLabelText('Min Opponent Frequency'), { target: { value: '8' } });
    fireEvent.change(screen.getByLabelText('Min Surprise Pick Rate Percent'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Max Surprise Pick Rate Percent'), { target: { value: '12' } });
    fireEvent.change(screen.getByLabelText('Max Eval Drop Centipawns'), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText('Max Depth Plies'), { target: { value: '10' } });

    fireEvent.click(screen.getByRole('button', { name: 'Auto-Crawl Repertoire' }));

    await waitFor(() => {
      expect(screen.getByTestId('builder-ready-summary')).toBeDefined();
    });

    expect(buildBranchFn).toHaveBeenCalledTimes(1);
    const callArgs = buildBranchFn.mock.calls[0]![0];
    expect(callArgs.name).toBe('Sicilian Crusher');
    expect(callArgs.color).toBe('w');
    expect(callArgs.fen).toBe('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -');
    expect(callArgs.mode).toBe('auto');
    expect(callArgs.config).toEqual({
      ratings: [2000, 2200],
      speeds: ['blitz', 'rapid', 'classical'],
      explorerDb: 'lichess',
      style: 'sharp',
      minOpponentFreq: 0.08,
      minSurpriseFreq: 0.02,
      maxSurpriseFreq: 0.12,
      maxEvalDropCp: 50,
      maxDepthPlies: 10,
      minCandidateGames: 1000,
      sharpnessWeight: 1,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save Repertoire' }));
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0]![0].name).toBe('Sicilian Crusher');
  });

  it('shows validation error on invalid custom FEN and disables build triggers', () => {
    render(<AutoBuilderModal open={true} onClose={vi.fn()} onComplete={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('Starting FEN'), { target: { value: 'not-a-fen' } });
    expect(screen.getByRole('alert').textContent).toContain('Invalid starting FEN');
    expect(screen.getByRole('button', { name: 'Auto-Crawl Repertoire' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Start Cyborg Mode' }).hasAttribute('disabled')).toBe(true);
  });

  it('runs Cyborg mode with Venom/WDL/Pick%/Eval badges, 1-click branch selection, and Auto-Crawl Remaining', async () => {
    const startFen = normalizeFen(STANDARD_START_FEN);
    const afterE4 = normalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -');
    const afterD4 = normalizeFen('rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq -');
    const afterD4D5 = normalizeFen('rnbqkbnr/ppp1pppp/8/3p4/3P4/8/PPP1PPPP/RNBQKBNR w KQkq -');
    const afterD4D5C4 = normalizeFen('rnbqkbnr/ppp1pppp/8/3p4/2PP4/8/PP2PPPP/RNBQKBNR b KQkq -');

    const requestedUrls: string[] = [];
    const queue = makeMockExplorerQueue(
      {
        [startFen]: {
          white: 10400,
          draws: 4400,
          black: 5200,
          moves: [
            { uci: 'e2e4', san: 'e4', white: 8400, draws: 3600, black: 4000, evalCp: 32, evalLossCp: 0 },
            { uci: 'd2d4', san: 'd4', white: 1500, draws: 400, black: 300, evalCp: 28, evalLossCp: 4 },
            { uci: 'g1f3', san: 'Nf3', white: 500, draws: 400, black: 900, evalCp: 15, evalLossCp: 17 },
          ],
        },
        [afterD4]: {
          white: 800,
          draws: 400,
          black: 800,
          moves: [
            { uci: 'd7d5', san: 'd5', white: 800, draws: 400, black: 800 },
          ],
        },
        [afterD4D5]: {
          white: 1200,
          draws: 400,
          black: 400,
          moves: [
            { uci: 'c2c4', san: 'c4', white: 1000, draws: 300, black: 300, evalCp: 35, evalLossCp: 0 },
            { uci: 'g1f3', san: 'Nf3', white: 200, draws: 100, black: 100, evalCp: 18, evalLossCp: 17 },
          ],
        },
        [afterD4D5C4]: {
          white: 0,
          draws: 0,
          black: 0,
          moves: [],
        },
        [afterE4]: {
          white: 0,
          draws: 0,
          black: 0,
          moves: [],
        },
      },
      requestedUrls,
    );

    const onComplete = vi.fn();
    render(
      <AutoBuilderModal
        open={true}
        onClose={vi.fn()}
        onComplete={onComplete}
        queue={queue}
        now={() => NOW}
      />,
    );

    fireEvent.change(screen.getByLabelText('Repertoire Name'), { target: { value: 'Cyborg Queens Gambit' } });
    fireEvent.change(screen.getByLabelText('Max Depth Plies'), { target: { value: '4' } });

    fireEvent.click(screen.getByRole('button', { name: 'Start Cyborg Mode' }));

    await waitFor(() => {
      expect(screen.getByTestId('cyborg-panel')).toBeDefined();
    });

    // Verify top candidates and badges for e4, d4, Nf3
    const d4Card = screen.getByTestId('cyborg-candidate-d2d4');
    expect(d4Card.textContent).toContain('d4');
    expect(d4Card.textContent).toContain('Venom');
    expect(d4Card.textContent).toContain('2,200 games · 68.2% Win');
    expect(d4Card.textContent).toContain('Pick 11.0%'); // 2,200 / 20,000
    expect(d4Card.textContent).toContain('Eval +0.28');
    expect(d4Card.textContent).toContain('Win 68.2%'); // 75 / 110
    expect(d4Card.textContent).toContain('Draw 18.2%'); // 20 / 110
    expect(d4Card.textContent).toContain('Loss 13.6%'); // 15 / 110

    // 1-click branch selection on #2 candidate (d4)
    fireEvent.click(screen.getByRole('button', { name: 'Choose d4' }));

    // Automatically expands opponent reply 1...d5 and pauses at White's 2nd move decision node!
    await waitFor(() => {
      expect(screen.getByTestId('cyborg-line').textContent).toBe('1. d4 1... d5');
    });

    expect(screen.getByTestId('cyborg-candidate-c2c4').textContent).toContain('c4');
    expect(screen.getByTestId('cyborg-candidate-c2c4').textContent).toContain('Eval +0.35');

    // Auto-Crawl Remaining from 1. d4 1... d5
    fireEvent.click(screen.getByRole('button', { name: 'Auto-Crawl Remaining' }));

    await waitFor(() => {
      expect(screen.getByTestId('builder-ready-summary')).toBeDefined();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save Repertoire' }));
    expect(onComplete).toHaveBeenCalledTimes(1);

    const saved = onComplete.mock.calls[0]![0] as Repertoire;
    expect(saved.name).toBe('Cyborg Queens Gambit');
    expect(saved.nodes[startFen]?.edges.map((e) => e.uci)).toEqual(['d2d4']);
    expect(saved.nodes[afterD4]?.edges.map((e) => e.uci)).toEqual(['d7d5']);
    expect(saved.nodes[afterD4D5]?.edges.map((e) => e.uci)).toContain('c2c4');
    expect(saved.nodes[afterD4D5]?.card).toBeDefined();
    expect(requestedUrls.length).toBeGreaterThanOrEqual(3);
  });

  it('merges crawled branches into an existing repertoire while preserving existing FSRS cards', async () => {
    const startFen = normalizeFen(STANDARD_START_FEN);
    const afterE4 = normalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -');
    const afterE4E5 = normalizeFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -');
    const afterE4E5Nf3 = normalizeFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq -');

    const existingCard = fromFsrsCard(
      { ...createEmptyCard(NOW), stability: 12.4, reps: 5 },
      { nodeFen: startFen, repertoireId: 'existing-id' },
    );

    const existingRepertoire: Repertoire = {
      id: 'existing-id',
      name: 'My White Rep',
      color: 'w',
      rootFen: startFen,
      nodes: {
        [startFen]: {
          fen: startFen,
          turn: 'w',
          card: existingCard,
          edges: [
            {
              uci: 'e2e4',
              san: 'e4',
              nextFen: afterE4,
              nags: [],
              comment: 'Best by test',
              annotations: { arrows: [], circles: [] },
            },
          ],
        },
        [afterE4]: {
          fen: afterE4,
          turn: 'b',
          edges: [],
        },
      },
      updatedAt: NOW.getTime() - 10_000,
    };

    const queue = makeMockExplorerQueue({
      [startFen]: {
        white: 12000,
        draws: 4000,
        black: 4000,
        moves: [{ uci: 'e2e4', san: 'e4', white: 12000, draws: 4000, black: 4000 }],
      },
      [afterE4]: {
        white: 8000,
        draws: 4000,
        black: 8000,
        moves: [{ uci: 'e7e5', san: 'e5', white: 8000, draws: 4000, black: 8000 }],
      },
      [afterE4E5]: {
        white: 13000,
        draws: 3000,
        black: 4000,
        moves: [{ uci: 'g1f3', san: 'Nf3', white: 13000, draws: 3000, black: 4000, evalCp: 30 }],
      },
      [afterE4E5Nf3]: { white: 0, draws: 0, black: 0, moves: [] },
    });

    const onComplete = vi.fn();
    render(
      <AutoBuilderModal
        open={true}
        onClose={vi.fn()}
        onComplete={onComplete}
        existingRepertoire={existingRepertoire}
        queue={queue}
        now={() => NOW}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Auto-Crawl Repertoire' }));

    await waitFor(() => {
      expect(screen.getByTestId('builder-ready-summary')).toBeDefined();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Merge & Save Repertoire' }));
    expect(onComplete).toHaveBeenCalledTimes(1);

    const merged = onComplete.mock.calls[0]![0] as Repertoire;
    expect(merged.id).toBe('existing-id');
    expect(merged.nodes[startFen]?.card?.stability).toBe(12.4);
    expect(merged.nodes[startFen]?.edges[0]?.comment).toBe('Best by test');
    expect(merged.nodes[afterE4E5]?.edges.map((e) => e.uci)).toContain('g1f3');
  });

  it('expands opponent root moves automatically in Black Cyborg mode and surfaces HTTP errors gracefully', async () => {
    const startFen = normalizeFen(STANDARD_START_FEN);
    const afterE4 = normalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -');
    const afterE4C5 = normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -');

    const blackQueue = makeMockExplorerQueue({
      [startFen]: {
        white: 10000,
        draws: 4000,
        black: 6000,
        moves: [{ uci: 'e2e4', san: 'e4', white: 10000, draws: 4000, black: 6000 }],
      },
      [afterE4]: {
        white: 8000,
        draws: 4000,
        black: 8000,
        moves: [
          { uci: 'c7c5', san: 'c5', white: 700, draws: 300, black: 1000, evalCp: -10, evalLossCp: 5 },
          { uci: 'e7e5', san: 'e5', white: 7300, draws: 3700, black: 7000, evalCp: -15, evalLossCp: 10 },
        ],
      },
      [afterE4C5]: { white: 0, draws: 0, black: 0, moves: [] },
    });

    render(<AutoBuilderModal open={true} onClose={vi.fn()} onComplete={vi.fn()} queue={blackQueue} now={() => NOW} />);

    // Select Black & test surprise range clamping
    fireEvent.click(screen.getByRole('button', { name: 'Black' }));
    fireEvent.change(screen.getByLabelText('Min Surprise Pick Rate Percent'), { target: { value: '18' } });
    expect(screen.getByTestId('surprise-range-value').textContent).toBe('18% – 18%');

    fireEvent.click(screen.getByRole('button', { name: 'Start Cyborg Mode' }));

    await waitFor(() => {
      expect(screen.getByTestId('cyborg-line').textContent).toBe('1. e4');
    });
    expect(screen.getByTestId('cyborg-candidate-c7c5')).toBeDefined();

    // Error handling test with failing queue
    cleanup();
    const errorQueue = new LichessExplorerQueue({
      cache: new DexieExplorerCache(`test-explorer-cache-${++cacheSeq}`),
      fetchFn: async () => new Response('Server error', { status: 500 }),
    });
    render(<AutoBuilderModal open={true} onClose={vi.fn()} onComplete={vi.fn()} queue={errorQueue} />);
    fireEvent.click(screen.getByRole('button', { name: 'Auto-Crawl Repertoire' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('500');
    });
  });

  it('prioritizes opponent replies from PersonalBook and highlights where the builder replaces an existing habit', async () => {
    const startFen = normalizeFen(STANDARD_START_FEN);
    const afterE4 = normalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -');
    const afterE4C5 = normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -');
    const afterE4E5 = normalizeFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -');
    const afterMorraD4 = normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/3PP3/8/PPP2PPP/RNBQKBNR b KQkq -');
    const afterAlapinC3 = normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/2P5/PP1P1PPP/RNBQKBNR b KQkq -');

    // In Lichess population, 1...e5 is more common (70%) than 1...c5 (25%),
    // but in the user's personal games, they face 1...c5 in 18 games vs 1...e5 in 2 games.
    // At 1.e4 c5, the user's existing habit is 2.c3 (12 games, 4W 5D 3L = 33% W),
    // while the builder recommends 2.d4 (Smith-Morra setup) with higher Venom Score.
    const personalBook: PersonalBook = {
      id: 'personal-white',
      username: 'tal_attacker',
      platform: 'lichess',
      color: 'w',
      totalGamesIndexed: 20,
      sealedArchiveMonths: [],
      lastSyncedTimestampMs: NOW.getTime(),
      nodes: {
        [afterE4]: {
          fen: afterE4,
          turn: 'b',
          totalGames: 20,
          wins: 10,
          draws: 4,
          losses: 6,
          playerMoves: {},
          opponentMoves: {
            c7c5: {
              uci: 'c7c5',
              san: 'c5',
              nextFen: afterE4C5,
              games: 18,
              wins: 7,
              draws: 5,
              losses: 6,
              lastPlayedMs: NOW.getTime(),
              avgOpponentRating: 1980,
            },
            e7e5: {
              uci: 'e7e5',
              san: 'e5',
              nextFen: afterE4E5,
              games: 2,
              wins: 1,
              draws: 0,
              losses: 1,
              lastPlayedMs: NOW.getTime() - 1000,
              avgOpponentRating: 1950,
            },
          },
        },
        [afterE4C5]: {
          fen: afterE4C5,
          turn: 'w',
          totalGames: 18,
          wins: 6,
          draws: 6,
          losses: 6,
          playerMoves: {
            c2c3: {
              uci: 'c2c3',
              san: 'c3',
              nextFen: afterAlapinC3,
              games: 14,
              wins: 4,
              draws: 6,
              losses: 4,
              lastPlayedMs: NOW.getTime(),
              avgOpponentRating: 1990,
            },
          },
          opponentMoves: {},
        },
      },
    };

    const queue = makeMockExplorerQueue({
      [startFen]: {
        white: 11000,
        draws: 4000,
        black: 5000,
        moves: [{ uci: 'e2e4', san: 'e4', white: 11000, draws: 4000, black: 5000, evalCp: 30, evalLossCp: 0 }],
      },
      [afterE4]: {
        white: 10000,
        draws: 4000,
        black: 6000,
        moves: [
          { uci: 'e7e5', san: 'e5', white: 7200, draws: 2800, black: 4000 },
          { uci: 'c7c5', san: 'c5', white: 2800, draws: 1200, black: 2000 },
        ],
      },
      [afterE4C5]: {
        white: 10400,
        draws: 3600,
        black: 6000,
        moves: [
          {
            uci: 'd2d4',
            san: 'd4',
            white: 1240,
            draws: 160,
            black: 600,
            evalCp: 25,
            evalLossCp: 5,
            multiPvEvalsCp: [25, -45, -90],
          },
          {
            uci: 'c2c3',
            san: 'c3',
            white: 900,
            draws: 1100,
            black: 1000,
            evalCp: 10,
            evalLossCp: 12,
            multiPvEvalsCp: [10, 5, 2],
          },
        ],
      },
      [afterE4E5]: { white: 0, draws: 0, black: 0, moves: [] },
      [afterMorraD4]: { white: 0, draws: 0, black: 0, moves: [] },
      [afterAlapinC3]: { white: 0, draws: 0, black: 0, moves: [] },
    });

    render(
      <AutoBuilderModal
        open={true}
        onClose={vi.fn()}
        onComplete={vi.fn()}
        personalBook={personalBook}
        queue={queue}
        now={() => NOW}
      />,
    );

    const biasToggle = screen.getByTestId('toggle-personal-bias') as HTMLInputElement;
    expect(biasToggle.checked).toBe(true);
    expect(screen.getByTestId('personal-book-status').textContent).toContain('@tal_attacker');

    fireEvent.click(screen.getByRole('button', { name: 'Start Cyborg Mode' }));

    await waitFor(() => {
      expect(screen.getByTestId('cyborg-panel')).toBeDefined();
    });

    // Pick 1. e4 at root
    fireEvent.click(screen.getByRole('button', { name: 'Choose e4' }));

    // Because 1...c5 was faced 18 times in personalBook vs 2 times for 1...e5,
    // 1...c5 is prioritized first despite 1...e5 having higher Lichess population frequency!
    await waitFor(() => {
      expect(screen.getByTestId('cyborg-line').textContent).toBe('1. e4 1... c5');
    });

    expect(screen.getByTestId('cyborg-personal-faced-badge').textContent).toContain('Faced 18× in your games');

    // Habit replacement banner & candidate badge highlight that d4 replaces existing habit c3
    const banner = screen.getByTestId('habit-replacement-banner');
    expect(banner.textContent).toContain('Habit Upgrade Detected');
    expect(banner.textContent).toContain('d4');
    expect(banner.textContent).toContain('c3');
    expect(banner.textContent).toContain('14 games');

    expect(screen.getByTestId('habit-replacement-badge-d2d4').textContent).toContain('Replaces habit c3');
    expect(screen.getByTestId('current-habit-badge-c2c3').textContent).toContain('Your habit');
  });

  it('filters out high-draw and flat-cliff lines when Anti-Dry / Force Sharpness and Min Opponent Cliff (cp) are enabled', async () => {
    const startFen = normalizeFen(STANDARD_START_FEN);
    const afterE4 = normalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -');

    const queue = makeMockExplorerQueue({
      [startFen]: {
        white: 10000,
        draws: 6000,
        black: 4000,
        moves: [
          // High draw (55% draw) + flat MultiPV (cliff = 4 cp) -> should be filtered out by Anti-Dry
          {
            uci: 'e2e4',
            san: 'e4',
            white: 5000,
            draws: 11000,
            black: 4000,
            evalCp: 20,
            evalLossCp: 0,
            multiPvEvalsCp: [20, 17, 15],
          },
          // Sharp, low draw (10% draw) + high opponent cliff (cliff = 100 cp)
          {
            uci: 'd2d4',
            san: 'd4',
            white: 1400,
            draws: 200,
            black: 400,
            evalCp: 28,
            evalLossCp: 4,
            multiPvEvalsCp: [35, -55, -80],
          },
          // Low draw (15%) but modest cliff (26cp) -> filtered out when Min Opponent Cliff is set to 60 cp
          {
            uci: 'c2c4',
            san: 'c4',
            white: 1200,
            draws: 300,
            black: 500,
            evalCp: 22,
            evalLossCp: 6,
            multiPvEvalsCp: [22, -3, -8],
          },
        ],
      },
      [afterE4]: { white: 0, draws: 0, black: 0, moves: [] },
    });

    render(
      <AutoBuilderModal
        open={true}
        onClose={vi.fn()}
        onComplete={vi.fn()}
        queue={queue}
        now={() => NOW}
      />,
    );

    const antiDryToggle = screen.getByTestId('toggle-anti-dry') as HTMLInputElement;
    expect(antiDryToggle.checked).toBe(false);
    fireEvent.click(antiDryToggle);
    expect(antiDryToggle.checked).toBe(true);

    const cliffSlider = screen.getByTestId('min-opponent-cliff-slider');
    fireEvent.change(cliffSlider, { target: { value: '60' } });
    expect(screen.getByTestId('min-opponent-cliff-value').textContent).toBe('60 cp');

    fireEvent.click(screen.getByRole('button', { name: 'Start Cyborg Mode' }));

    await waitFor(() => {
      expect(screen.getByTestId('cyborg-panel')).toBeDefined();
    });

    // Both e4 (dry 55% draw + 4cp cliff) and c4 (26cp cliff < 60cp threshold) were filtered out,
    // leaving only d4 (100cp cliff)!
    expect(screen.queryByTestId('cyborg-candidate-e2e4')).toBeNull();
    expect(screen.queryByTestId('cyborg-candidate-c2c4')).toBeNull();
    expect(screen.getByTestId('cyborg-candidate-d2d4')).toBeDefined();
    expect(screen.getByTestId('candidate-cliff-d2d4').textContent).toContain('Cliff 100 cp');
    expect(screen.getByTestId('anti-dry-filtered-badge').textContent).toContain('Filtered 2 dry/flat lines');
  });

  it('persists Lichess API token and falls back gracefully to Stockfish + PersonalBook on HTTP 401', async () => {
    setLichessToken('');
    try {
      const queue401 = new LichessExplorerQueue({
        cache: new DexieExplorerCache(`test-401-cache-${++cacheSeq}`),
        fetchFn: async () => new Response('Unauthorized', { status: 401 }),
      });

      const personalBook = createEmptyPersonalBook({
        username: 'Hero',
        platform: 'chesscom',
        color: 'w',
      });
      indexGamesBatch(
        ['[White "Hero"][Black "Rival"][Result "1-0"]\n1. d4 d5 1-0'],
        personalBook,
      );

      render(
        <AutoBuilderModal
          open={true}
          onClose={vi.fn()}
          onComplete={vi.fn()}
          queue={queue401}
          personalBook={personalBook}
          now={() => NOW}
        />,
      );

      // Token link and input are displayed when no token is configured
      const createLink = screen.getByTestId('lichess-token-create-link') as HTMLAnchorElement;
      expect(createLink.href).toBe(LICHESS_OAUTH_CREATE_URL);

      const tokenInput = screen.getByTestId('lichess-token-input') as HTMLInputElement;
      fireEvent.change(tokenInput, { target: { value: 'lip_builder_ui_token' } });
      fireEvent.click(screen.getByTestId('save-lichess-token-btn'));
      expect(localStorage.getItem(LICHESS_TOKEN_STORAGE_KEY)).toBe('lip_builder_ui_token');

      // Run Auto-Build against HTTP 401 -> must fall back cleanly to Stockfish + PersonalBook
      fireEvent.click(screen.getByRole('button', { name: 'Start Cyborg Mode' }));

      await waitFor(
        () => {
          expect(screen.getByTestId('cyborg-panel')).toBeDefined();
        },
        { timeout: 20_000 },
      );

      expect(screen.getByTestId('lichess-fallback-badge').textContent).toContain(
        'Stockfish MultiPV 3 + Personal Book fallback',
      );
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      setLichessToken('');
    }
  });

  it('locks the Smith-Morra tabiya stem, supports Current Board & Fill Gaps modes, and filters 1-game flukes in Cyborg UI', async () => {
    const smithMorraPgn =
      '[Event "Smith-Morra Gambit"]\n[Result "*"]\n\n1. e4 c5 2. d4 cxd4 3. c3 dxc3 4. Nxc3 Nc6 5. Nf3 *';
    const existingRep = compilePgnToRepertoire(smithMorraPgn, 'Smith-Morra Gambit', 'w', {
      id: 'seed-smith-morra-gambit',
      now: NOW,
    });

    const after4Nxc3 = normalizeFen('rnbqkbnr/pp1ppppp/8/8/4P3/2N5/PP3PPP/R1BQKBNR b KQkq - 0 4');
    const after4Nxc3Nc6 = normalizeFen('r1bqkbnr/pp1ppppp/2n5/8/4P3/2N5/PP3PPP/R1BQKBNR w KQkq - 0 5');
    const after4Nxc3E6 = normalizeFen('rnbqkbnr/pp1p1ppp/4p3/8/4P3/2N5/PP3PPP/R1BQKBNR w KQkq - 0 5');

    const requestedUrls: string[] = [];
    const queue = makeMockExplorerQueue(
      {
        [after4Nxc3]: {
          white: 15_000,
          draws: 5_000,
          black: 10_000,
          moves: [
            { uci: 'b8c6', san: 'Nc6', white: 11_000, draws: 3_500, black: 7_500 },
            // Uncovered common reply 4...e6
            { uci: 'e7e6', san: 'e6', white: 4_000, draws: 1_500, black: 2_500 },
          ],
        },
        [after4Nxc3Nc6]: {
          white: 18_000,
          draws: 4_000,
          black: 8_000,
          moves: [
            // 1-game 100% win fluke -> must be hidden by Min Candidate Games (1,000)
            { uci: 'a2a3', san: 'a3', white: 1, draws: 0, black: 0, evalCp: 10, evalLossCp: 5 },
            // Legit 2,400-game 60% win sideline
            { uci: 'f1c4', san: 'Bc4', white: 1440, draws: 160, black: 800, evalCp: 22, evalLossCp: 6 },
            // Legit 20,000-game mainline
            { uci: 'g1f3', san: 'Nf3', white: 10000, draws: 4000, black: 6000, evalCp: 28, evalLossCp: 0 },
          ],
        },
        [after4Nxc3E6]: {
          white: 4500,
          draws: 1200,
          black: 2300,
          moves: [
            { uci: 'g1f3', san: 'Nf3', white: 2800, draws: 700, black: 1500, evalCp: 25, evalLossCp: 0 },
          ],
        },
      },
      requestedUrls,
    );

    render(
      <AutoBuilderModal
        open={true}
        onClose={vi.fn()}
        onComplete={vi.fn()}
        existingRepertoire={existingRep}
        currentBoardFen={after4Nxc3Nc6}
        currentBoardSanPath={['1.e4', 'c5', '2.d4', 'cxd4', '3.c3', 'dxc3', '4.Nxc3', 'Nc6']}
        queue={queue}
        now={() => NOW}
      />,
    );

    // Mode A defaults to locked Smith-Morra stem
    expect(screen.getByTestId('locked-stem-summary').textContent).toContain(
      '1.e4 c5 2.d4 cxd4 3.c3 dxc3 4.Nxc3',
    );
    expect(screen.getByTestId('min-candidate-games-value').textContent).toBe('1,000 games');

    // Step stem forward/back with +/- controls
    fireEvent.click(screen.getByTestId('stem-lock-ply-btn'));
    expect(screen.getByTestId('locked-stem-summary').textContent).toContain('4... Nc6'.replace('4... ', ''));
    fireEvent.click(screen.getByTestId('stem-unlock-ply-btn'));
    expect(screen.getByTestId('locked-stem-summary').textContent).toContain(
      '1.e4 c5 2.d4 cxd4 3.c3 dxc3 4.Nxc3',
    );

    // Run Cyborg in Mode A -> must NOT query Move 1, only after 4.Nxc3
    fireEvent.click(screen.getByRole('button', { name: 'Start Cyborg Mode' }));
    await waitFor(() => {
      expect(screen.getByTestId('cyborg-panel')).toBeDefined();
    });

    expect(requestedUrls.some((u) => u.includes(encodeURIComponent(STANDARD_START_FEN.split(' ')[0]!)))).toBe(false);
    // 1-game fluke a3 must be filtered out; Bc4 displays exact game count badge
    expect(screen.queryByTestId('cyborg-candidate-a2a3')).toBeNull();
    expect(screen.getByTestId('candidate-games-badge-f1c4').textContent).toBe('2,400 games · 60.0% Win');

    // Switch back to config, test Mode B (Current Board Position) & Mode C (Fill Repertoire Gaps)
    fireEvent.click(screen.getByRole('button', { name: 'Reset Configuration' }));
    fireEvent.click(screen.getByTestId('anchor-mode-current-board'));
    expect(screen.getByTestId('current-board-anchor-panel').textContent).toContain('4.Nxc3');

    fireEvent.click(screen.getByTestId('anchor-mode-fill-gaps'));
    fireEvent.click(screen.getByRole('button', { name: 'Auto-Crawl Repertoire' }));

    await waitFor(() => {
      expect(screen.getByTestId('ready-discovered-gaps')).toBeDefined();
    });
    expect(screen.getByTestId('ready-discovered-gaps').textContent).toContain('e6');
    expect(screen.getByTestId('ready-discovered-gaps').textContent).toContain('Nf3');
  });
});

describe('AutoBuilderModal opening database', () => {
  it('queries the Masters database when selected, without rating/speed filters', async () => {
    const enqueue = vi.fn().mockResolvedValue({ white: 0, draws: 0, black: 0, moves: [] });
    const queue = { enqueue, getCache: () => ({ get: async () => undefined, set: async () => undefined }) };
    const buildBranchFn = vi.fn().mockResolvedValue(
      compilePgnToRepertoire('1. e4 *', 'Masters Built', 'w', { id: 'masters-built' }),
    );
    render(
      <AutoBuilderModal
        open
        onClose={() => {}}
        onComplete={() => {}}
        queue={queue as never}
        buildBranchFn={buildBranchFn}
      />,
    );
    fireEvent.click(screen.getByTestId('explorer-db-masters'));
    expect(screen.getByTestId('masters-db-note')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Auto-Crawl Repertoire' }));
    await waitFor(() => expect(buildBranchFn).toHaveBeenCalledTimes(1));
    expect(buildBranchFn.mock.calls[0]![0].config.explorerDb).toBe('masters');
  });

  it('displays Locked Trunk badge, Sharpness Weight slider, Decisiveness/Smoothed Win% badges, and 1-click Add to Repertoire', async () => {
    const startFen = normalizeFen(STANDARD_START_FEN);
    const rep = compilePgnToRepertoire('1. e4 c5 2. d4 cxd4 3. c3 dxc3 4. Nxc3 *', 'Smith-Morra Gambit', 'w');
    const afterNxc3 = normalizeFen('rnbqkbnr/pp1ppppp/8/8/4P3/2N5/PP3PPP/R1BQKBNR b KQkq -');
    const afterNc6 = normalizeFen('r1bqkbnr/pp1ppppp/2n5/8/4P3/2N5/PP3PPP/R1BQKBNR w KQkq -');
    const queue = makeMockExplorerQueue({
      [afterNxc3]: {
        white: 5000,
        draws: 1000,
        black: 4000,
        moves: [{ uci: 'b8c6', san: 'Nc6', white: 4000, draws: 800, black: 3200 }],
      },
      [afterNc6]: {
        white: 2200,
        draws: 400,
        black: 1400,
        moves: [
          {
            uci: 'g1f3',
            san: 'Nf3',
            white: 1500,
            draws: 250,
            black: 750,
            evalCp: 25,
            evalLossCp: 5,
            multiPvEvalsCp: [-25, -95, -140],
          },
        ],
      },
    });
    const onComplete = vi.fn();

    render(
      <AutoBuilderModal
        open
        onClose={vi.fn()}
        onComplete={onComplete}
        existingRepertoire={rep}
        queue={queue}
        now={() => NOW}
      />,
    );

    expect(screen.getByTestId('locked-trunk-badge').textContent).toContain('Locked Trunk');
    const weightSlider = screen.getByTestId('sharpness-weight-slider') as HTMLInputElement;
    fireEvent.change(weightSlider, { target: { value: '1.6' } });
    expect(screen.getByTestId('sharpness-weight-value').textContent).toBe('1.6×');

    fireEvent.click(screen.getByRole('button', { name: 'Start Cyborg Mode' }));
    await waitFor(() => expect(screen.getByTestId('cyborg-candidate-g1f3')).toBeDefined());
    expect(screen.getByTestId('candidate-smoothed-win-g1f3').textContent).toContain('Smoothed');
    expect(screen.getByTestId('candidate-decisiveness-g1f3').textContent).toContain('Decisive');

    // 1-click "Add to Repertoire" commits the move immediately
    fireEvent.click(screen.getByTestId('add-candidate-to-rep-g1f3'));
    expect(onComplete).toHaveBeenCalledTimes(1);
    const saved = onComplete.mock.calls[0]![0] as Repertoire;
    expect(saved.nodes[afterNc6]?.edges.some((e) => e.uci === 'g1f3')).toBe(true);
    expect(startFen).toBeTruthy();
  });
});
