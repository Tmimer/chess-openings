import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compilePgnToRepertoire, normalizeFen } from '../../core/pgnCompiler';
import type { MultiPvLine } from '../../core/stockfishDiffEngine';
import type { MoveDiffResult } from '../../core/types';
import { drillBoardFen } from '../../core/drillEngine';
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
    expect(screen.getByTestId('eval-delta').textContent).toContain('0.75 pawns better for you');
    expect(screen.getByText('Claims central space on e4')).toBeDefined();

    cleanup();
    render(<DrillArena repertoire={rep} nodes={[]} now={() => NOW} />);
    expect(screen.getByTestId('session-complete').textContent).toContain('Nothing to drill right now');
  });

  it('says the user move is not a mistake when Stockfish rates it above the book move', () => {
    const rep = makeRep();
    const afterE4E5 = drillBoardFen(rep, normalizeFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2'));
    const betterDiff: MoveDiffResult = {
      userMoveUci: 'g1f3',
      bookMoveUci: 'f1c4',
      userEvalCp: 54,
      bookEvalCp: 20,
      evalDeltaCp: -34,
      refutationMoveUci: 'b8c6',
      refutationSan: 'Nc6',
      userPv: ['b8c6', 'f1b5'],
      bookPv: ['g8f6', 'd2d3'],
      squareDiffs: [],
      summaryDiffs: [],
    };
    render(<MoveDiffDrawer open={true} onClose={() => {}} fen={afterE4E5} diff={betterDiff} />);
    const delta = screen.getByTestId('eval-delta').textContent ?? '';
    expect(delta).toContain('your move 0.34 pawns better than the book move');
    expect(delta).not.toContain('−');
    // Move numbers continue from the real position (2...Nc6), not from 1.
    expect(screen.getByTestId('user-line').textContent).toBe('2... Nc6 3. Bb5');
  });

  it('drillBoardFen restores the fullmove number from the repertoire path', () => {
    const rep = makeRep();
    const fullmoveOf = (fen: string) => drillBoardFen(rep, normalizeFen(fen)).split(' ')[5];
    expect(fullmoveOf(rep.rootFen)).toBe('1');
    // After 1.e4 (Black to move): still move 1
    expect(fullmoveOf('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1')).toBe('1');
    // After 1.e4 e5 2.Nf3 (Black to move): move 2
    expect(fullmoveOf('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2')).toBe('2');
  });

  it('displays live Stockfish MultiPV 3 analysis in Sandbox Mode with clickable PV moves and Reset to Drill Position', async () => {
    const rep = makeRep();
    const onBoardFenChange = vi.fn();
    const mockLines: MultiPvLine[] = [
      {
        rank: 1,
        evalCp: 145,
        pvUci: ['e2e4', 'c7c5', 'd2d4', 'c5d4', 'c2c3', 'd4c3'],
        pvSan: ['e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3'],
      },
      {
        rank: 2,
        evalCp: 35,
        pvUci: ['d2d4', 'd7d5', 'c2c4', 'e7e6', 'b1c3', 'g8f6'],
        pvSan: ['d4', 'd5', 'c4', 'e6', 'Nc3', 'Nf6'],
      },
      {
        rank: 3,
        evalCp: -80,
        pvUci: ['c2c4', 'e7e5', 'b1c3', 'g8f6', 'g1f3', 'b8c6'],
        pvSan: ['c4', 'e5', 'Nc3', 'Nf6', 'Nf3', 'Nc6'],
      },
    ];
    const analyzeMultiPvFn = vi.fn().mockResolvedValue(mockLines);

    render(
      <DrillArena
        repertoire={rep}
        analyzeMultiPvFn={analyzeMultiPvFn}
        onBoardFenChange={onBoardFenChange}
        now={() => NOW}
      />,
    );

    expect(onBoardFenChange).toHaveBeenCalledWith(rep.rootFen);

    // Enter Sandbox Mode -> opens live Stockfish Multi-PV panel
    fireEvent.click(screen.getByRole('button', { name: 'Sandbox Mode' }));
    expect(screen.getByTestId('stockfish-analysis-panel')).toBeDefined();

    await waitFor(() => {
      expect(screen.getByTestId('multipv-line-1')).toBeDefined();
    });

    expect(screen.getByTestId('eval-bar')).toBeDefined();
    expect(screen.getByTestId('eval-score-badge').textContent).toBe('+1.45');
    expect(screen.getByTestId('multipv-line-2').textContent).toContain('+0.35');
    expect(screen.getByTestId('multipv-line-3').textContent).toContain('−0.80');

    // Clicking the 2nd move (1... c5) of PV #1 plays 1.e4 c5 on the Sandbox board
    fireEvent.click(screen.getByTestId('pv-move-1-1'));
    const afterE4C5 = normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq c6');
    expect(onBoardFenChange).toHaveBeenCalledWith(afterE4C5);

    // Clicking "Reset to Drill Position" restores the board back to the drill position
    const resetBtn = screen.getByTestId('reset-to-drill-btn');
    expect(resetBtn.hasAttribute('disabled')).toBe(false);
    fireEvent.click(resetBtn);
    expect(onBoardFenChange).toHaveBeenLastCalledWith(rep.rootFen);
  });
});
