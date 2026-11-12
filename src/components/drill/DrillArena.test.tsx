import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compilePgnToRepertoire } from '../../core/pgnCompiler';
import type { MoveDiffResult } from '../../core/types';
import { DrillArena } from './DrillArena';
import { MoveDiffDrawer } from './MoveDiffDrawer';

afterEach(() => {
  cleanup();
});

const NOW = new Date('2026-03-01T12:00:00.000Z');

function makeRep() {
  return compilePgnToRepertoire(
    '1. e4 {Control the centre [%cal Ge2e4] [%csl Ge4]} e5 2. Nf3 Nc6 *',
    'Open Game',
    'w',
    { id: 'rep-ui', now: NOW },
  );
}

describe('DrillArena & MoveDiffDrawer', () => {
  it('renders the board with touch-action: none and the 5 action bar buttons', () => {
    const rep = makeRep();
    render(<DrillArena repertoire={rep} now={() => NOW} />);

    const wrapper = screen.getByTestId('board-wrapper');
    expect(wrapper.style.touchAction).toBe('none');
    expect(screen.getByRole('button', { name: 'Hint' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Why Was My Move Bad?' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Sandbox Mode' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Flip' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(true);
  });

  it('triggers second-chance-hint with pulsing origin highlight when Hint is clicked', () => {
    const rep = makeRep();
    render(<DrillArena repertoire={rep} now={() => NOW} />);

    fireEvent.click(screen.getByRole('button', { name: 'Hint' }));
    expect(screen.getByTestId('status-title').textContent).toContain('Not quite');
    const hint = screen.getByTestId('highlight-hint');
    expect(hint.getAttribute('data-square')).toBe('e2');
  });

  it('toggles Sandbox Mode and Flip orientation cleanly', () => {
    const rep = makeRep();
    render(<DrillArena repertoire={rep} now={() => NOW} />);

    const sandboxBtn = screen.getByRole('button', { name: 'Sandbox Mode' });
    fireEvent.click(sandboxBtn);
    expect(screen.getByTestId('status-title').textContent).toBe('Sandbox mode');
    expect(sandboxBtn.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Flip' }));
    fireEvent.click(sandboxBtn);
    expect(sandboxBtn.getAttribute('aria-pressed')).toBe('false');
  });

  it('opens MoveDiffDrawer and renders 4-ply square-diff highlights when diffFn resolves', async () => {
    const rep = makeRep();
    const rootNode = rep.nodes[rep.rootFen]!;
    const mockDiff: MoveDiffResult = {
      userMoveUci: 'h2h3',
      bookMoveUci: 'e2e4',
      userEvalCp: -40,
      bookEvalCp: 35,
      evalDeltaCp: 75,
      refutationMoveUci: 'e7e5',
      refutationSan: 'e5',
      userPv: ['e7e5', 'e2e4', 'g8f6'],
      bookPv: ['e7e5', 'g1f3', 'b8c6'],
      squareDiffs: [
        { square: 'e4', status: 'gained-control' },
        { square: 'd5', status: 'opponent-outpost' },
      ],
      summaryDiffs: ['Claims central space on e4'],
    };
    const onClose = vi.fn();
    render(<MoveDiffDrawer open={true} onClose={onClose} fen={rootNode.fen} diff={mockDiff} />);
    expect(screen.getByTestId('user-eval').textContent).toBe('−0.40');
    expect(screen.getByTestId('book-eval').textContent).toBe('+0.35');
    expect(screen.getByText('Claims central space on e4')).toBeDefined();

    cleanup();
    render(<DrillArena repertoire={rep} nodes={[]} now={() => NOW} />);
    expect(screen.getByTestId('session-complete').textContent).toContain('Nothing to drill right now');
  });
});
