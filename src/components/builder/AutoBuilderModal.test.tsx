import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyCard } from 'ts-fsrs';
import { DexieExplorerCache, LichessExplorerQueue } from '../../core/lichessAutoBuilder';
import type { LichessExplorerResponse } from '../../core/lichessAutoBuilder';
import { normalizeFen, STANDARD_START_FEN } from '../../core/pgnCompiler';
import { fromFsrsCard } from '../../core/types';
import type { Repertoire } from '../../core/types';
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
      style: 'sharp',
      minOpponentFreq: 0.08,
      minSurpriseFreq: 0.02,
      maxSurpriseFreq: 0.12,
      maxEvalDropCp: 50,
      maxDepthPlies: 10,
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
          white: 520,
          draws: 220,
          black: 260,
          moves: [
            { uci: 'e2e4', san: 'e4', white: 420, draws: 180, black: 200, evalCp: 32, evalLossCp: 0 },
            { uci: 'd2d4', san: 'd4', white: 75, draws: 20, black: 15, evalCp: 28, evalLossCp: 4 },
            { uci: 'g1f3', san: 'Nf3', white: 25, draws: 20, black: 45, evalCp: 15, evalLossCp: 17 },
          ],
        },
        [afterD4]: {
          white: 40,
          draws: 20,
          black: 40,
          moves: [
            { uci: 'd7d5', san: 'd5', white: 40, draws: 20, black: 40 },
          ],
        },
        [afterD4D5]: {
          white: 60,
          draws: 20,
          black: 20,
          moves: [
            { uci: 'c2c4', san: 'c4', white: 50, draws: 15, black: 15, evalCp: 35, evalLossCp: 0 },
            { uci: 'g1f3', san: 'Nf3', white: 10, draws: 5, black: 5, evalCp: 18, evalLossCp: 17 },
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
    expect(d4Card.textContent).toContain('Pick 11.0%'); // 110 / 1000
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
        white: 600,
        draws: 200,
        black: 200,
        moves: [{ uci: 'e2e4', san: 'e4', white: 600, draws: 200, black: 200 }],
      },
      [afterE4]: {
        white: 400,
        draws: 200,
        black: 400,
        moves: [{ uci: 'e7e5', san: 'e5', white: 400, draws: 200, black: 400 }],
      },
      [afterE4E5]: {
        white: 650,
        draws: 150,
        black: 200,
        moves: [{ uci: 'g1f3', san: 'Nf3', white: 650, draws: 150, black: 200, evalCp: 30 }],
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
        white: 500,
        draws: 200,
        black: 300,
        moves: [{ uci: 'e2e4', san: 'e4', white: 500, draws: 200, black: 300 }],
      },
      [afterE4]: {
        white: 400,
        draws: 200,
        black: 400,
        moves: [
          { uci: 'c7c5', san: 'c5', white: 35, draws: 15, black: 50, evalCp: -10, evalLossCp: 5 },
          { uci: 'e7e5', san: 'e5', white: 365, draws: 185, black: 350, evalCp: -15, evalLossCp: 10 },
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
});
