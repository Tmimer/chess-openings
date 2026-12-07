import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compilePgnToRepertoire } from '../../core/pgnCompiler';
import type { Repertoire } from '../../core/types';
import { ProgressView } from './ProgressView';

afterEach(() => cleanup());

const NOW = new Date(2026, 4, 10, 12, 0, 0);

function lapsedRep(): Repertoire {
  const rep = compilePgnToRepertoire('1. e4 e5 2. Nf3 Nc6 3. Bb5 *', 'Ruy Lopez', 'w', { id: 'ruy', now: NOW });
  const afterE5 = Object.values(rep.nodes).find((n) => n.turn === 'w' && n.edges[0]?.san === 'Nf3')!;
  const card = {
    ...afterE5.card!,
    state: 2,
    stability: 4,
    difficulty: 6,
    reps: 4,
    lapses: 2,
    due: new Date(NOW.getTime() + 3 * 86_400_000).toISOString(),
    last_review: new Date(NOW.getTime() - 86_400_000).toISOString(),
    lastReviewMs: NOW.getTime() - 86_400_000,
  };
  return { ...rep, nodes: { ...rep.nodes, [afterE5.fen]: { ...afterE5, card } } };
}

describe('ProgressView', () => {
  it('shows headline numbers, the forecast and the weakest position with working actions', () => {
    const rep = lapsedRep();
    const other = compilePgnToRepertoire('1. d4 *', 'QP', 'w', { id: 'qp', now: NOW });
    const onDrill = vi.fn();
    const onShow = vi.fn();
    render(
      <ProgressView
        repertoires={[rep, other]}
        activeRepertoireId="ruy"
        onDrillPosition={onDrill}
        onShowPosition={onShow}
        now={() => NOW}
      />,
    );

    expect(screen.getByTestId('stat-due').textContent).toContain('2');
    expect(screen.getByTestId('stat-due').textContent).toContain('of 3 positions');
    expect(screen.getByTestId('stat-recall').textContent).toMatch(/\d+%/);
    expect(screen.getByTestId('stat-lapses').textContent).toContain('2');
    expect(screen.getByTestId('forecast-day-0').getAttribute('aria-label')).toBe('Today: 2 due');
    expect(screen.getByTestId('forecast-day-3').getAttribute('aria-label')).toContain('1 due');

    const weak = screen.getByTestId('weak-position');
    expect(weak.textContent).toContain('1.e4 1...e5');
    expect(weak.textContent).toContain('Forgotten 2×');
    fireEvent.click(within(weak).getByRole('button', { name: /Drill/ }));
    fireEvent.click(within(weak).getByRole('button', { name: /Show/ }));
    expect(onDrill).toHaveBeenCalledWith('ruy', expect.any(String));
    expect(onShow).toHaveBeenCalledWith('ruy', onDrill.mock.calls[0]![1]);

    fireEvent.click(screen.getByRole('button', { name: /Show table/ }));
    expect(screen.getByTestId('forecast-table').textContent).toContain('Today');
  });

  it('switches to all repertoires with a per-repertoire table', () => {
    render(
      <ProgressView
        repertoires={[lapsedRep(), compilePgnToRepertoire('1. d4 *', 'QP', 'w', { id: 'qp', now: NOW })]}
        activeRepertoireId="ruy"
        now={() => NOW}
      />,
    );
    expect(screen.queryByTestId('progress-repertoire-table')).toBeNull();
    fireEvent.click(screen.getByTestId('progress-scope-all'));
    const table = screen.getByTestId('progress-repertoire-table');
    expect(table.textContent).toContain('Ruy Lopez');
    expect(table.textContent).toContain('QP');
    expect(screen.getByTestId('stat-due').textContent).toContain('of 4 positions');
  });
});
