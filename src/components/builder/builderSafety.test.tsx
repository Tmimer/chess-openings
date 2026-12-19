/** What the Venom Builder must not do to a user's repertoire, or to a build that is still running. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Chess } from 'chess.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DexieExplorerCache, LichessExplorerQueue } from '../../core/lichessAutoBuilder';
import type { LichessExplorerMove } from '../../core/lichessAutoBuilder';
import { compilePgnToRepertoire, normalizeFen, STANDARD_START_FEN } from '../../core/pgnCompiler';
import type { NormalizedFen, RepertoireEdge } from '../../core/types';
import { AutoBuilderModal } from './AutoBuilderModal';
import { createAntiDryEvalDropGate, upsertEdgeOnNode } from './builderUtils';

afterEach(cleanup);

const at = (...moves: string[]): NormalizedFen => {
  const board = new Chess();
  moves.forEach((m) => board.move(m));
  return normalizeFen(board.fen());
};
const popular = (uci: string, san: string): LichessExplorerMove => ({
  uci, san, white: 5_000, draws: 500, black: 5_000, evalCp: 20, evalLossCp: 0, multiPvEvalsCp: [-20, -90, -120],
});
const explorer = (positions: Record<string, LichessExplorerMove[]>) =>
  new LichessExplorerQueue({
    cache: { get: () => undefined, set: () => undefined },
    fetchFn: (async (url: string) => {
      const fen = normalizeFen(new URL(url).searchParams.get('fen')!);
      return new Response(JSON.stringify({ white: 0, draws: 0, black: 0, moves: positions[fen] ?? [] }));
    }) as unknown as typeof fetch,
  });

describe('a running build', () => {
  it('survives re-renders of the app, and stops when the dialog closes', async () => {
    let signal: AbortSignal | undefined;
    const buildBranchFn = vi.fn((opts: { signal?: AbortSignal }) => {
      signal = opts.signal;
      return new Promise<never>(() => {});
    });
    // The app passes a new `onClose` with every render, and renders every second during a 429 cooldown.
    const modal = (open = true) => (
      <AutoBuilderModal open={open} onClose={() => {}} onComplete={() => {}} buildBranchFn={buildBranchFn as never} />
    );
    const { rerender } = render(modal());
    fireEvent.click(screen.getByRole('button', { name: 'Auto-Crawl Repertoire' }));
    await waitFor(() => expect(buildBranchFn).toHaveBeenCalledTimes(1));
    rerender(modal());
    rerender(modal());
    expect(signal!.aborted).toBe(false);
    rerender(modal(false));
    expect(signal!.aborted).toBe(true);
  });

  it('Escape still reaches the newest onClose', () => {
    const [first, second] = [vi.fn(), vi.fn()];
    const { rerender } = render(<AutoBuilderModal open onClose={first} onComplete={() => {}} />);
    rerender(<AutoBuilderModal open onClose={second} onComplete={() => {}} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe('Cyborg mode', () => {
  it('numbers moves from the real position and never asks for a second move in the opening trunk', async () => {
    const rep = compilePgnToRepertoire('1. e4 e5 2. Nf3 Nc6 3. d4 exd4 4. Bc4 *', 'Scotch Gambit', 'w', { id: 's' });
    render(
      <AutoBuilderModal
        open
        onClose={() => {}}
        onComplete={() => {}}
        existingRepertoire={rep}
        initialAnchorMode="current-board"
        currentBoardFen={at('e4', 'Nc6')}
        currentBoardSanPath={['1.e4', 'Nc6']}
        queue={explorer({
          [at('e4', 'Nc6')]: [popular('g1f3', 'Nf3')],
          [at('e4', 'Nc6', 'Nf3')]: [popular('e7e5', 'e5')], // transposes into the Scotch
          [at('e4', 'e5', 'Nf3', 'Nc6')]: [popular('f1b5', 'Bb5')],
          [at('e4', 'e5', 'Nf3', 'Nc6', 'd4')]: [popular('d7d6', 'd6')],
          [at('e4', 'e5', 'Nf3', 'Nc6', 'd4', 'd6')]: [popular('f1b5', 'Bb5')],
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Start Cyborg Mode' }));
    await waitFor(() => expect(screen.getByTestId('cyborg-candidate-g1f3')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Choose Nf3' }));
    // 3. d4 is settled: the next question comes one move later.
    await waitFor(() =>
      expect(screen.getByTestId('cyborg-line').textContent).toBe('1.e4 Nc6 2. Nf3 2... e5 3. d4 3... d6'),
    );
  });
});

describe('helpers', () => {
  const edge = (over: Partial<RepertoireEdge> = {}): RepertoireEdge => ({
    uci: 'e2e4', san: 'e4', nextFen: at('e4'), nags: [], annotations: { arrows: [], circles: [] }, ...over,
  });

  it('adding a recorded move again keeps what the user wrote and drew', () => {
    const mine = edge({
      comment: 'my plan', nags: [1], addedAt: 5, commentAt: 6, gameCount: 10,
      annotations: { arrows: [{ orig: 'e2', dest: 'e4', brush: 'red' }], circles: [] },
    });
    const node = { fen: normalizeFen(STANDARD_START_FEN), turn: 'w' as const, edges: [mine] };
    upsertEdgeOnNode(node, edge()); // the bare path to a personal-games task
    expect(node.edges).toEqual([mine]);
    upsertEdgeOnNode(node, edge({
      comment: 'Venom upgrade', venomScore: 70, gameCount: 9_000, annotations: { arrows: [{ orig: 'd2', dest: 'd4', brush: 'green' }], circles: [] },
    }));
    expect(node.edges).toEqual([{ ...mine, venomScore: 70, gameCount: 9_000 }]);

    const empty = { ...node, edges: [edge()] };
    upsertEdgeOnNode(empty, edge({ comment: 'Venom upgrade', nags: [5] }));
    expect(empty.edges[0]).toMatchObject({ comment: 'Venom upgrade', nags: [5] });
  });

  it('the anti-dry gate does not call a move sound that the engine could not check', async () => {
    const start = normalizeFen(STANDARD_START_FEN);
    const gate = (base?: () => undefined) =>
      createAntiDryEvalDropGate({ antiDryEnabled: true, minOpponentCliffCp: 0, maxEvalDropCp: 35, baseEvaluateMoveDropCp: base })!;
    const move = { uci: 'e2e4', san: 'e4', white: 60, draws: 5, black: 35 };
    expect(await gate(() => undefined)(start, 'e2e4', move)).toBeUndefined();
    expect(await gate()(start, 'e2e4', move)).toEqual({ evalLossCp: 0 }); // no engine in use at all
  });
});

describe('after a 401 from Lichess (E2E_BUGS.md P0-2, P1-7)', () => {
  const fenOf = (url: string) => normalizeFen(new URL(url).searchParams.get('fen')!);
  const lichessRefuses = () => {
    const asked: string[] = [];
    const queue = new LichessExplorerQueue({
      cache: new DexieExplorerCache(`sticky-${Math.random()}`),
      fetchFn: (async (url: string) => {
        asked.push(url);
        if (url.includes('/lichess?')) return new Response('', { status: 401 });
        const moves = fenOf(url) === normalizeFen(STANDARD_START_FEN) ? [popular('e2e4', 'e4'), popular('d2d4', 'd4')] : [];
        return new Response(JSON.stringify({ white: 12_000, draws: 4_000, black: 8_000, moves }));
      }) as unknown as typeof fetch,
    });
    return { queue, asked };
  };

  it('labels estimates, and a Masters build afterwards shows real numbers again', async () => {
    const { queue, asked } = lichessRefuses();
    render(<AutoBuilderModal open onClose={() => {}} onComplete={() => {}} queue={queue} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start Cyborg Mode' }));
    const panel = await screen.findByTestId('cyborg-panel');
    expect(within(panel).getAllByText('Estimated (Stockfish fallback)').length).toBeGreaterThan(0);
    expect(panel.textContent).not.toMatch(/\d games|Pick|Draw|Decisive/);
    expect(screen.getByTestId('lichess-fallback-badge')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Reset Configuration' }));
    fireEvent.click(screen.getByTestId('explorer-db-masters'));
    expect(screen.queryByTestId('lichess-fallback-badge')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start Cyborg Mode' }));
    const e4 = await screen.findByTestId('cyborg-candidate-e2e4');
    expect(asked.some((u) => u.includes('/masters?'))).toBe(true);
    expect(e4.textContent).toContain('10,500 games');
    expect(e4.textContent).toContain('Pick 43.8%'); // 10,500 of 24,000; used to be over 100 %
    expect(screen.queryByText('Estimated (Stockfish fallback)')).toBeNull();
  });
});
