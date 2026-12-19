/** The second-chance protocol played through the real component: moves, shortcuts, syncs in between. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Chess } from 'chess.js';
import { Rating } from 'ts-fsrs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compilePgnToRepertoire } from '../../core/pgnCompiler';
import type { FSRSCardState, NormalizedFen, Repertoire } from '../../core/types';
import type { ChessgroundBoardProps } from '../board/ChessgroundBoard';
import { DrillArena } from './DrillArena';
import type { DrillArenaProps } from './DrillArena';

const board = vi.hoisted(() => ({ props: null as unknown as ChessgroundBoardProps }));
vi.mock('../board/ChessgroundBoard', () => ({
  ChessgroundBoard: (props: ChessgroundBoardProps) => {
    board.props = props;
    return <div data-testid="board" data-fen={props.fen} />;
  },
}));

afterEach(cleanup);

const NOW = new Date('2026-03-01T12:00:00.000Z');
const play = (uci: string) => act(() => board.props.onMove!(uci.slice(0, 2), uci.slice(2, 4)));
const press = (key: string) => fireEvent.keyDown(window, { key });
const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next' }));
const title = () => screen.getByTestId('status-title').textContent;
const weakCount = () => screen.queryByTestId('weak-count')?.textContent ?? '0';
const finished = () => screen.queryByTestId('session-complete') !== null;

/** One position to drill: 1. e4. */
const single = () => compilePgnToRepertoire('1. e4 *', 'E4', 'w', { id: 'r', now: NOW });

function arena(repertoire: Repertoire, props: Partial<DrillArenaProps> = {}) {
  const cards: FSRSCardState[] = [];
  const onSessionComplete = vi.fn();
  const element = (rep: Repertoire) => (
    <DrillArena
      repertoire={rep}
      now={() => NOW}
      leadInMs={0}
      onCardUpdate={(c) => cards.push(c)}
      onSessionComplete={onSessionComplete}
      {...props}
    />
  );
  const view = render(element(repertoire));
  return { cards, onSessionComplete, update: (rep: Repertoire) => view.rerender(element(rep)) };
}

describe('second-chance protocol', () => {
  it('wrong, then right: graded Again, and one cold pass is needed before the session ends', () => {
    const { cards, onSessionComplete } = arena(single());
    play('d2d4');
    expect(title()).toContain('Not quite');
    expect(cards).toHaveLength(0);
    play('e2e4');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.lapses + cards[0]!.reps).toBeGreaterThan(0);
    expect(cards[0]!.consecutiveColdHits).toBe(0);
    expect(weakCount()).toBe('1');
    next();
    expect(finished()).toBe(false);
    play('e2e4');
    expect(cards[1]!.consecutiveColdHits).toBe(1);
    next();
    expect(finished()).toBe(true);
    expect(onSessionComplete).toHaveBeenCalledTimes(1);
  });

  it('wrong twice: the solution must be played, then two cold passes in a row; a miss starts the count again', () => {
    const { cards } = arena(single());
    play('d2d4');
    play('c2c4');
    expect(screen.getByTestId('forced-replay-badge')).toBeTruthy();
    play('g1f3'); // anything but the solution is refused
    expect(screen.getByTestId('forced-replay-badge')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(true);
    play('e2e4');
    next();

    play('e2e4'); // cold pass 1 of 2
    next();
    expect(finished()).toBe(false);
    play('d2d4'); // ...and a miss on the second
    play('e2e4');
    next();
    play('e2e4'); // 1 of 2 again
    expect(cards.at(-1)!.consecutiveColdHits).toBe(1);
    next();
    expect(finished()).toBe(false);
    play('e2e4');
    next();
    expect(finished()).toBe(true);
  });

  it('"R" puts the pieces back but does not give a missed first try back', () => {
    const { cards } = arena(single());
    play('d2d4');
    const resets = board.props.resetToken!;
    press('r');
    expect(board.props.resetToken).toBeGreaterThan(resets);
    expect(title()).toContain('Not quite');
    play('e2e4');
    expect(screen.getByTestId('weak-count').textContent).toBe('1'); // used to be a cold pass, graded Good
    expect(cards[0]!.consecutiveColdHits).toBe(0);
  });

  it('"R" does not skip replaying the solution, and cannot be used to collect cold passes', () => {
    const { cards } = arena(single());
    play('d2d4');
    play('c2c4');
    press('r');
    expect(screen.getByTestId('forced-replay-badge')).toBeTruthy();
    play('e2e4');
    press('r');
    play('e2e4');
    expect(cards).toHaveLength(1);
    expect(weakCount()).toBe('1');
  });
});

describe('repertoire changes during a session', () => {
  const two = () => compilePgnToRepertoire('1. e4 e5 2. Nf3 *', 'Two', 'w', { id: 'r', now: NOW });
  const without = (rep: Repertoire, fen: NormalizedFen): Repertoire => {
    const nodes = { ...rep.nodes };
    delete nodes[fen];
    return { ...rep, nodes };
  };
  const nf3Fen = (rep: Repertoire) => Object.values(rep.nodes).find((n) => n.edges[0]?.uci === 'g1f3')!.fen;

  it('skips queued and weak positions that were deleted, so the session can still end', () => {
    const rep = two();
    const { update } = arena(rep, { nodes: [rep.nodes[nf3Fen(rep)]!, rep.nodes[rep.rootFen]!] });
    play('a2a3');
    play('g1f3'); // 2. Nf3 is weak now
    next();
    play('e2e4');
    update(without(rep, nf3Fen(rep)));
    next();
    expect(finished()).toBe(true);
  });

  it('moves on when the position on the board is deleted', () => {
    const rep = two();
    const { update } = arena(rep, { nodes: [rep.nodes[nf3Fen(rep)]!, rep.nodes[rep.rootFen]!] });
    expect(board.props.fen.split(' ')[0]).toBe(nf3Fen(rep).split(' ')[0]);
    update(without(rep, nf3Fen(rep)));
    expect(board.props.fen.split(' ')[0]).toBe(rep.rootFen.split(' ')[0]);
    play('e2e4');
    next();
    expect(finished()).toBe(true);
  });

  it('continues from a later review that a sync brought in', () => {
    const rep = single();
    const { cards, update } = arena(rep);
    play('d2d4');
    play('e2e4');
    const remote: FSRSCardState = { ...cards[0]!, reps: 40, lastReviewMs: NOW.getTime() + 1000, consecutiveColdHits: 9 };
    update({ ...rep, nodes: { ...rep.nodes, [rep.rootFen]: { ...rep.nodes[rep.rootFen]!, card: remote } } });
    next();
    play('e2e4');
    expect(cards[1]!.reps).toBe(40);
    expect(cards[1]!.consecutiveColdHits).toBe(1); // the streak belongs to this session
  });
});

describe('engine requests', () => {
  it('aborts a move comparison when the next position comes up', () => {
    const rep = compilePgnToRepertoire('1. e4 e5 2. Nf3 *', 'Two', 'w', { id: 'r', now: NOW });
    let signal: AbortSignal | undefined;
    const diffFn = vi.fn((_f, _u, _b, opts?: { signal?: AbortSignal }) => {
      signal = opts?.signal;
      return new Promise<never>(() => {});
    });
    arena(rep, { diffFn: diffFn as never });
    play('d2d4');
    play('e2e4');
    fireEvent.click(screen.getByRole('button', { name: 'Why Was My Move Bad?' }));
    expect(signal?.aborted).toBe(false);
    press('Escape');
    next();
    expect(signal?.aborted).toBe(true);
  });
});

it('Again really is the lowest ts-fsrs grade', () => {
  expect(Rating.Again).toBe(1);
});

describe('nothing gives the answer away before it was given (E2E_BUGS.md P1-2)', () => {
  it('tells the rest of the page when to hide it', () => {
    const onRecallChange = vi.fn();
    arena(single(), { onRecallChange });
    const key = onRecallChange.mock.lastCall![0] as string;
    expect(key).toBeTruthy();
    play('d2d4');
    expect(onRecallChange).toHaveBeenLastCalledWith(key); // still hidden on the second try
    play('c2c4');
    expect(onRecallChange).toHaveBeenLastCalledWith(null); // revealed
    play('e2e4');
    next();
    expect(onRecallChange.mock.lastCall![0]).toBeTruthy(); // cold re-drill: hidden again
    expect(onRecallChange.mock.lastCall![0]).not.toBe(key);
    press('s');
    expect(onRecallChange).toHaveBeenLastCalledWith(null); // Sandbox
  });

  it('"Why was my move bad?" waits until the position is solved or revealed', () => {
    const diffFn = vi.fn(() => new Promise<never>(() => {}));
    arena(single(), { diffFn: diffFn as never });
    const why = screen.getByRole('button', { name: 'Why Was My Move Bad?' });
    play('d2d4');
    expect(why.hasAttribute('disabled')).toBe(true);
    press('w');
    expect(diffFn).not.toHaveBeenCalled();
    play('c2c4');
    expect(why.hasAttribute('disabled')).toBe(false);
    press('w');
    expect(diffFn).toHaveBeenCalledTimes(1);
  });

  it('engine lines pause while a move is asked for', async () => {
    const analyzeMultiPvFn = vi.fn(async () => [
      { rank: 1 as const, depth: 14, evalCp: 30, pvUci: ['e2e4'], pvSan: ['e4'] },
    ]);
    arena(single(), { analyzeMultiPvFn });
    fireEvent.click(screen.getByTestId('toggle-engine-lines-btn'));
    expect(screen.getByTestId('toggle-engine-lines-btn').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('stockfish-analysis-panel')).toBeNull();
    play('e2e4');
    expect(await screen.findByTestId('multipv-line-1')).toBeTruthy();
    expect(screen.getByTestId('engine-depth').textContent).toBe('depth 14');
    expect(analyzeMultiPvFn).toHaveBeenCalledTimes(1); // only for the position after the answer
  });
});

describe('the comparison of two moves (P1-5)', () => {
  it('shows the board after the mistake, where the refutation is a legal move', async () => {
    const rep = compilePgnToRepertoire('1. e4 c5 2. d4 cxd4 3. c3 *', 'Morra', 'w', { id: 'r', now: NOW });
    const position = Object.values(rep.nodes).find((n) => n.edges[0]?.san === 'c3')!;
    const onBoardFenChange = vi.fn();
    const diffFn = vi.fn(async () => ({
      userMoveUci: 'f1a6', bookMoveUci: 'c2c3', userEvalCp: -300, bookEvalCp: 0, evalDeltaCp: 300,
      refutationMoveUci: 'b8a6', refutationSan: 'Nxa6', userPv: ['b8a6'], bookPv: ['d4c3'], squareDiffs: [], summaryDiffs: [],
    }));
    arena(rep, { nodes: [position], diffFn, onBoardFenChange });
    play('f1a6');
    play('c2c3');
    fireEvent.click(screen.getByRole('button', { name: 'Why Was My Move Bad?' }));
    await screen.findByTestId('eval-delta');

    const shown = new Chess(board.props.fen);
    expect(shown.get('a6')).toEqual({ type: 'b', color: 'w' });
    const red = board.props.shapes!.find((s) => s.brush === 'red')!;
    expect(shown.move({ from: red.orig, to: red.dest! }).san).toBe('Nxa6');
    expect(board.props.lastMove).toEqual(['f1', 'a6']);
    expect(board.props.shapes!.some((s) => s.brush === 'green' && s.orig === 'c2' && s.dest === 'c3')).toBe(true);
    expect(onBoardFenChange.mock.lastCall![0]).toBe(position.fen); // the tree stays at a position it knows
    press('Escape');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('smaller things', () => {
  it('says that the opponent moves first', () => {
    vi.useFakeTimers();
    try {
      const rep = compilePgnToRepertoire('1. e4 e5 2. Nf3 *', 'Two', 'w', { id: 'r', now: NOW });
      const second = Object.values(rep.nodes).find((n) => n.edges[0]?.san === 'Nf3')!;
      arena(rep, { nodes: [second], leadInMs: 450 });
      expect(title()).toContain('Opponent to move');
      act(() => void vi.advanceTimersByTime(450));
      expect(title()).toBe('Your move');
    } finally {
      vi.useRealTimers();
    }
  });

  it('steps back along the line of a position picked in the tree', () => {
    const rep = compilePgnToRepertoire('1. e4 e5 2. Nf3 Nc6 3. Bb5 *', 'Ruy', 'w', { id: 'r', now: NOW });
    const deep = Object.values(rep.nodes).find((n) => n.edges[0]?.san === 'Bb5')!;
    const onBoardFenChange = vi.fn();
    arena(rep, { previewRequest: { fen: deep.fen, token: 1 }, onBoardFenChange });
    expect(onBoardFenChange).toHaveBeenLastCalledWith(deep.fen);
    press('ArrowLeft');
    expect(screen.getByTestId('sandbox-line').textContent).toContain('Nf3');
    expect(screen.getByTestId('sandbox-line').textContent).not.toContain('Nc6');
    press('ArrowRight');
    expect(onBoardFenChange).toHaveBeenLastCalledWith(deep.fen);
    press('ArrowUp');
    expect(onBoardFenChange).toHaveBeenLastCalledWith(rep.rootFen);
  });

  it('counts positions, not attempts', () => {
    arena(single());
    play('d2d4');
    play('c2c4');
    play('e2e4');
    next();
    play('e2e4');
    next();
    play('e2e4');
    next();
    expect(screen.getByTestId('session-complete').textContent).toMatch(/Reviewed1\D/);
  });
});
