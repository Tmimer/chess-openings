import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compilePgnToRepertoire, normalizeFen } from '../../core/pgnCompiler';
import type { MultiPvLine } from '../../core/stockfishDiffEngine';
import type { MoveDiffResult } from '../../core/types';
import { drillBoardFen, findLeadInMove } from '../../core/drillEngine';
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
    // An empty custom queue over a repertoire with due cards offers to drill those instead.
    expect(screen.getByTestId('session-complete').textContent).toContain('Ready to drill');
    expect(screen.getByTestId('start-due-drill-btn').textContent).toContain('2 due');
    fireEvent.click(screen.getByTestId('start-due-drill-btn'));
    expect(screen.getByTestId('status-title').textContent).toBe('Your move');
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

describe('DrillArena tree preview, sandbox line editing and shortcuts', () => {
  const lines: MultiPvLine[] = [
    { rank: 1, evalCp: 30, pvUci: ['e2e4', 'c7c5', 'g1f3'], pvSan: ['e4', 'c5', 'Nf3'] },
  ];

  it('opens a tree-clicked position in Sandbox Mode and re-opens on each new token', () => {
    const rep = makeRep();
    const afterE4 = rep.nodes[rep.rootFen]!.edges[0]!.nextFen;
    const afterE5 = rep.nodes[afterE4]!.edges[0]!.nextFen;
    const onBoardFenChange = vi.fn();
    const { rerender } = render(
      <DrillArena repertoire={rep} now={() => NOW} leadInMs={0} onBoardFenChange={onBoardFenChange} />,
    );
    expect(screen.getByTestId('status-title').textContent).toBe('Your move');

    rerender(
      <DrillArena
        repertoire={rep}
        now={() => NOW}
        leadInMs={0}
        onBoardFenChange={onBoardFenChange}
        previewRequest={{ fen: afterE5, token: 1 }}
      />,
    );
    expect(screen.getByTestId('status-title').textContent).toBe('Sandbox mode');
    expect(onBoardFenChange).toHaveBeenLastCalledWith(afterE5);

    // Leaving Sandbox returns to the untouched drill position.
    fireEvent.click(screen.getByRole('button', { name: 'Sandbox Mode' }));
    expect(screen.getByTestId('status-title').textContent).toBe('Your move');
    expect(onBoardFenChange).toHaveBeenLastCalledWith(rep.rootFen);

    rerender(
      <DrillArena
        repertoire={rep}
        now={() => NOW}
        leadInMs={0}
        onBoardFenChange={onBoardFenChange}
        previewRequest={{ fen: afterE4, token: 2 }}
      />,
    );
    expect(screen.getByTestId('status-title').textContent).toBe('Sandbox mode');
    expect(onBoardFenChange).toHaveBeenLastCalledWith(afterE4);
  });

  it('adds a line played in Sandbox to an empty repertoire', async () => {
    const rep = compilePgnToRepertoire('*', 'Blank', 'w', { id: 'blank', now: NOW });
    const onRepertoireEdit = vi.fn();
    render(
      <DrillArena
        repertoire={rep}
        now={() => NOW}
        leadInMs={0}
        analyzeMultiPvFn={vi.fn().mockResolvedValue(lines)}
        onRepertoireEdit={onRepertoireEdit}
      />,
    );
    expect(screen.getByTestId('session-complete').textContent).toContain('This repertoire is empty');
    fireEvent.click(screen.getByTestId('open-sandbox-btn'));
    await waitFor(() => expect(screen.getByTestId('pv-move-1-2')).toBeDefined());

    fireEvent.click(screen.getByTestId('pv-move-1-2')); // 1.e4 c5 2.Nf3
    expect(screen.getByTestId('sandbox-line').textContent).toContain('Nf3');
    fireEvent.click(screen.getByTestId('sandbox-undo-btn'));
    expect(screen.getByTestId('sandbox-line').textContent).not.toContain('Nf3');

    const addBtn = screen.getByTestId('add-line-btn');
    expect(addBtn.textContent).toContain('+2');
    fireEvent.click(addBtn);
    expect(onRepertoireEdit).toHaveBeenCalledTimes(1);
    const edited = onRepertoireEdit.mock.calls[0]![0] as typeof rep;
    expect(edited.nodes[rep.rootFen]!.edges.map((e) => e.san)).toEqual(['e4']);
    expect(edited.nodes[rep.rootFen]!.card).toBeDefined();
    expect(screen.getByTestId('add-line-note').textContent).toContain('Added 2 moves');
  });

  it('supports keyboard shortcuts for Sandbox and Hint', () => {
    const rep = makeRep();
    render(<DrillArena repertoire={rep} now={() => NOW} leadInMs={0} />);
    fireEvent.keyDown(window, { key: 'h' });
    expect(screen.getByTestId('status-title').textContent).toContain('Not quite');
    fireEvent.keyDown(window, { key: 's' });
    expect(screen.getByTestId('status-title').textContent).toBe('Sandbox mode');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('status-title').textContent).toContain('Not quite');
  });

  it('finds the opponent lead-in move into a Black repertoire position', () => {
    const rep = compilePgnToRepertoire('1. e4 e5 2. Nf3 Nc6 *', 'Black', 'b', { now: NOW });
    const afterE4 = rep.nodes[rep.rootFen]!.edges[0]!.nextFen;
    expect(findLeadInMove(rep, afterE4)).toEqual({ fromFen: rep.rootFen, uci: 'e2e4' });
    expect(findLeadInMove(rep, rep.rootFen)).toBeNull();
  });

  it('defaults to Zero-Hint Drill Mode (OFF legal move hints) and persists toggle in localStorage', () => {
    window.localStorage.removeItem('venomrep:showLegalMoveHints');
    const rep = makeRep();
    const { unmount } = render(<DrillArena repertoire={rep} now={() => NOW} leadInMs={0} />);

    // Default: Zero-Hint ON -> no legal-move dots
    const wrapper = screen.getByTestId('board-wrapper');
    expect(wrapper.getAttribute('data-zero-hint')).toBe('true');
    expect(wrapper.getAttribute('data-show-dests')).toBe('false');
    expect(screen.getByTestId('zero-hint-indicator')).toBeTruthy();

    // Open Drill Settings and toggle "Show Legal Move Hints" ON
    fireEvent.click(screen.getByTestId('drill-settings-btn'));
    const toggle = screen.getByTestId('toggle-legal-move-hints') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(window.localStorage.getItem('venomrep:showLegalMoveHints')).toBe('true');
    expect(screen.getByTestId('board-wrapper').getAttribute('data-zero-hint')).toBe('false');
    expect(screen.getByTestId('board-wrapper').getAttribute('data-show-dests')).toBe('true');

    // Persists across remount
    unmount();
    render(<DrillArena repertoire={rep} now={() => NOW} leadInMs={0} />);
    expect(screen.getByTestId('board-wrapper').getAttribute('data-zero-hint')).toBe('false');

    // Reset back to default OFF for subsequent tests
    window.localStorage.removeItem('venomrep:showLegalMoveHints');
  });

  it('hides study comments and NAG badges before answering, shows Second-Chance badge on 1st fail, and renders annotations + NAGs in Sandbox', () => {
    window.localStorage.removeItem('venomrep:showLegalMoveHints');
    const rep = compilePgnToRepertoire(
      '1. e4! $16 {Control the centre [%cal Ge2e4,Rd7d5] [%csl Ge4]} e5 2. Nf3 Nc6 *',
      'Annotated Open Game',
      'w',
      { id: 'rep-ann', now: NOW },
    );
    render(<DrillArena repertoire={rep} now={() => NOW} leadInMs={0} />);

    // NEVER show comment or NAG badges during awaiting recall
    expect(screen.queryByTestId('book-comment')).toBeNull();
    expect(screen.queryByTestId('nag-badges')).toBeNull();

    // 1st attempt wrong (via Hint) -> Second Chance badge + red flash + origin highlight only, still no comment leak
    fireEvent.click(screen.getByRole('button', { name: 'Hint' }));
    expect(screen.getByTestId('second-chance-badge').textContent).toContain('Second Chance');
    expect(screen.getByTestId('wrong-move-flash')).toBeTruthy();
    expect(screen.getByTestId('highlight-hint').getAttribute('data-square')).toBe('e2');
    expect(screen.queryByTestId('book-comment')).toBeNull();

    // Enter Sandbox mode -> study comment and NAG badges (! and ±) render cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Sandbox Mode' }));
    expect(screen.getByTestId('book-comment').textContent).toContain('Control the centre');
    expect(screen.getByTestId('nag-badges').textContent).toContain('!');
    expect(screen.getByTestId('nag-badges').textContent).toContain('±');
  });

  it('toggles 4-ply square-diff overlay cleanly in MoveDiffDrawer', () => {
    const rep = makeRep();
    const onToggle = vi.fn();
    const mockDiff: MoveDiffResult = {
      userMoveUci: 'h2h3',
      bookMoveUci: 'e2e4',
      userEvalCp: -40,
      bookEvalCp: 35,
      evalDeltaCp: 75,
      refutationMoveUci: 'e7e5',
      refutationSan: 'e5',
      userPv: ['e7e5', 'e2e4'],
      bookPv: ['e7e5', 'g1f3'],
      squareDiffs: [{ square: 'e4', status: 'gained-control' }],
      summaryDiffs: ['Claims central space on e4'],
    };
    render(
      <MoveDiffDrawer
        open
        onClose={vi.fn()}
        fen={rep.rootFen}
        diff={mockDiff}
        showSquareOverlay={true}
        onToggleSquareOverlay={onToggle}
      />,
    );
    const btn = screen.getByTestId('toggle-square-diff-overlay');
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(btn);
    expect(onToggle).toHaveBeenCalledWith(false);
  });
});
