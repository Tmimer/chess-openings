/** The second-chance protocol played through the real component: moves, shortcuts, syncs in between. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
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
    expect(cards[1]!.reps).toBe(41);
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
    fireEvent.click(screen.getByRole('button', { name: 'Why Was My Move Bad?' }));
    expect(signal?.aborted).toBe(false);
    press('Escape');
    play('e2e4');
    next();
    expect(signal?.aborted).toBe(true);
  });
});

it('Again really is the lowest ts-fsrs grade', () => {
  expect(Rating.Again).toBe(1);
});
