import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Chess } from 'chess.js';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PositionEvaluator } from '../../core/engineEvaluator';
import { compilePgnToRepertoire, normalizeFen } from '../../core/pgnCompiler';
import { loadSparringSession } from '../../core/sparring';
import { EngineUnavailableError, type BotEngine } from '../../core/sparringEngine';
import type { Repertoire } from '../../core/types';
import { VenomRepDB } from '../../db';
import { createEmptyPersonalBook, indexGameIntoBook } from '../../workers/pgnIndexer.worker';
import type { ChessgroundBoardProps } from '../board/ChessgroundBoard';
import { Sparring, type SparringProps } from './Sparring';

const board = vi.hoisted(() => ({ props: null as unknown as ChessgroundBoardProps }));
vi.mock('../board/ChessgroundBoard', () => ({
  ChessgroundBoard: (props: ChessgroundBoardProps) => {
    board.props = props;
    return <div data-testid="board">{props.children}</div>;
  },
}));

const fenAfter = (...moves: string[]) => {
  const chess = new Chess();
  for (const m of moves) chess.move(m);
  return chess.fen();
};

/** Level, except that Black is winning after `badLine`; the best move is `best` by position, else the first legal one. */
function evaluator(badLine: string[] = [], best: Record<string, string> = {}): PositionEvaluator {
  const bad = normalizeFen(fenAfter(...badLine));
  return async (fen) => {
    const scoreCp = badLine.length > 0 && normalizeFen(fen) === bad ? 300 : 0;
    const bestMoveUci = best[normalizeFen(fen)] ?? new Chess(fen).moves({ verbose: true })[0]!.lan;
    return { scoreCp, bestMoveUci, pv: [], lines: [{ multipv: 1, depth: 12, scoreCp, pv: [bestMoveUci] }] };
  };
}

/** An engine whose answers the test gives by hand. */
function manualEngine() {
  const asked: Array<{ fen: string; elo: number; signal: AbortSignal; answer: (uci: string) => void; fail: () => void }> = [];
  const engine: BotEngine = {
    warmUp: vi.fn(),
    dispose: vi.fn(),
    // Doesn't react to the signal: its answers are as late as can be.
    bestMove: (fen, elo, signal) =>
      new Promise((answer, reject) => asked.push({ fen, elo, signal, answer, fail: () => reject(new EngineUnavailableError()) })),
  };
  return { engine, asked };
}

let dbSeq = 0;
let database: VenomRepDB;
beforeEach(async () => {
  database = new VenomRepDB(`sparring-test-${++dbSeq}`);
  const book = createEmptyPersonalBook({ username: 'Rival', platform: 'chesscom', color: 'b' });
  for (let i = 0; i < 12; i++) {
    indexGameIntoBook('[White "x"]\n[Black "Rival"]\n[Result "1/2-1/2"]\n\n1. e4 e5 2. Nf3 Nc6 1/2-1/2', book);
  }
  await database.opponentBooks.put(book);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

function setup(props: Partial<SparringProps> = {}) {
  const manual = manualEngine();
  const onClose = vi.fn();
  const onSaveRepertoire = vi.fn<(r: Repertoire) => void>();
  const view = render(
    <StrictMode>
      <Sparring
        start={{ opponent: 'Rival', platform: 'chesscom', myColor: 'w' }}
        repertoires={[]}
        onSaveRepertoire={onSaveRepertoire}
        onClose={onClose}
        database={database}
        engine={manual.engine}
        evaluate={evaluator()}
        botDelayMs={0}
        {...props}
      />
    </StrictMode>,
  );
  return { ...manual, onClose, onSaveRepertoire, view };
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const myTurn = () => waitFor(() => expect(board.props.dests).toBeDefined());
const play = async (uci: string) => {
  await myTurn();
  act(() => board.props.onMove!(uci.slice(0, 2), uci.slice(2, 4)));
};
const start = async () => {
  await screen.findByText('12 games by Rival as Black');
  click('Start the game');
  await myTurn();
};
const moves = () => screen.queryByTestId('sparring-moves')?.textContent ?? '';
const status = () => screen.getByTestId('sparring-status').textContent;

describe('Sparring', () => {
  it('answers from their games, says how often, and only then', async () => {
    setup();
    await start();
    expect(status()).toContain('Your move');
    await play('e2e4');
    expect(board.props.dests).toBeUndefined();
    expect(status()).toContain('Rival is thinking…');
    expect(status()).not.toContain('Played in');
    await waitFor(() => expect(moves()).toBe('1. e4e5'));
    expect(status()).toContain('Rival played 1... e5');
    expect(status()).toContain('Played in 12 of 12 games.');
    expect(screen.getByTestId('sparring-book-badge').textContent).toBe('In book');
  });

  it('goes on with the engine at the chosen strength when their games end', async () => {
    const { asked, engine } = setup();
    await screen.findByText('12 games by Rival as Black');
    click('Strong');
    click('Start the game');
    await waitFor(() => expect(engine.warmUp).toHaveBeenCalled());
    await play('d2d4');
    await waitFor(() => expect(asked.length).toBeGreaterThan(0));
    expect(asked.at(-1)).toMatchObject({ fen: fenAfter('d4'), elo: 2100 });
    await act(async () => asked.at(-1)!.answer('d7d5'));
    await waitFor(() => expect(moves()).toBe('1. d4d5'));
    expect(status()).toContain("You have left Rival's games. From here on Stockfish (Strong) plays for them.");
    expect(screen.getByTestId('sparring-book-badge').textContent).toBe('Out of book');
  });

  it('ignores an engine answer that comes after a takeback', async () => {
    const { asked } = setup();
    await start();
    await play('d2d4');
    await waitFor(() => expect(asked.length).toBeGreaterThan(0));
    const late = asked.at(-1)!;
    click('Take back');
    expect(late.signal.aborted).toBe(true);
    await play('c2c4');
    await act(async () => late.answer('e7e6')); // possible here too, but it was meant for 1. d4
    expect(moves()).toBe('1. c4');
    await waitFor(() => expect(asked.at(-1)!.fen).toBe(fenAfter('c4')));
    await act(async () => asked.at(-1)!.answer('e7e5'));
    await waitFor(() => expect(moves()).toBe('1. c4e5'));
    click('Take back');
    expect(moves()).toBe('');
  });

  it('stops the engine when the screen is left', async () => {
    const { asked, engine, view } = setup();
    await start();
    await play('d2d4');
    await waitFor(() => expect(asked.length).toBeGreaterThan(0));
    view.unmount();
    expect(asked.at(-1)!.signal.aborted).toBe(true);
    expect(engine.dispose).toHaveBeenCalled();
  });

  it('says so when the engine is not available, and can go on without it', async () => {
    const { asked } = setup();
    await start();
    await play('d2d4');
    await waitFor(() => expect(asked.length).toBeGreaterThan(0));
    await act(async () => asked.at(-1)!.fail());
    expect((await screen.findByRole('alert')).textContent).toContain("Stockfish isn't answering");

    const before = asked.length;
    click('Try again');
    await waitFor(() => expect(asked.length).toBeGreaterThan(before));
    await act(async () => asked.at(-1)!.answer('0000')); // no real answer either
    await screen.findByRole('alert');

    click('Go on with simple moves');
    await myTurn();
    expect(status()).toContain('a simple engine plays for them');
    expect(moves()).toMatch(/^1\. d4\S+$/);
  });

  it('keeps the game over a remount', async () => {
    const first = setup();
    await start();
    await play('e2e4');
    await waitFor(() => expect(moves()).toBe('1. e4e5'));
    click('Flip board');
    expect(board.props.orientation).toBe('b');
    first.view.unmount();
    setup({ start: null });
    expect(moves()).toBe('1. e4e5');
    expect(board.props.orientation).toBe('b');
    await play('g1f3');
    await waitFor(() => expect(moves()).toBe('1. e4e52. Nf3Nc6'));
  });

  it('asks before resigning, then reviews; a rematch starts over', async () => {
    setup();
    await start();
    await play('e2e4');
    await waitFor(() => expect(moves()).toBe('1. e4e5'));
    click('Resign');
    click('Play on');
    expect(screen.queryByTestId('sparring-result')).toBeNull();
    click('Resign');
    click('Yes, resign');
    expect(screen.getByTestId('sparring-result').textContent).toBe('You resigned. Rival wins.');
    expect(board.props.dests).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Continue this game' })).toBeNull();
    await screen.findByText('None worth mentioning in your first move.');
    expect(screen.getByTestId('review-book-end').textContent).toContain("You stayed in Rival's games the whole way.");
    const { seed } = loadSparringSession()!.game;
    click('Rematch');
    await myTurn();
    expect(moves()).toBe('');
    expect(loadSparringSession()!.game.seed).not.toBe(seed);
  });

  it('reviews a stopped game: end of their games, my repertoire, my mistake', async () => {
    const rep = compilePgnToRepertoire('1. e4 e5 2. Nf3 Nc6 3. Bb5 *', 'Spanish', 'w', { id: 'spanish' });
    const { asked } = setup({
      repertoires: [rep],
      evaluate: evaluator(['e4', 'e5', 'Nf3', 'Nc6', 'Nxe5'], { [normalizeFen(fenAfter('e4', 'e5', 'Nf3', 'Nc6'))]: 'f1c4' }),
    });
    await start();
    await play('e2e4');
    await waitFor(() => expect(moves()).toBe('1. e4e5'));
    await play('g1f3');
    await waitFor(() => expect(moves()).toBe('1. e4e52. Nf3Nc6'));
    await play('f3e5');
    await waitFor(() => expect(asked.length).toBeGreaterThan(0));
    await act(async () => asked.at(-1)!.answer('c6e5'));
    await myTurn();
    click('Stop and review');

    expect(screen.getByTestId('sparring-result').textContent).toBe('Stopped after 3 moves.');
    expect(screen.getByTestId('review-book-end').textContent).toContain('They ended after your 3. Nxe5. From 3... Nxe5 on');
    expect(screen.getByTestId('review-prep').textContent).toContain('You left it with 3. Nxe5. It says 3. Bb5 (Spanish).');
    await screen.findByText(/lost 3\.0 pawns/);
    expect(screen.getByTestId('review-mistake').textContent).toContain('Better was 3. Bc4.');
    // My repertoire already has a move there.
    expect(screen.queryByRole('button', { name: /to my repertoire/ })).toBeNull();

    fireEvent.click(screen.getAllByRole('button', { name: 'Show on board' }).at(-1)!);
    expect(board.props.fen).toBe(fenAfter('e4', 'e5', 'Nf3', 'Nc6'));
    expect(board.props.shapes).toEqual([
      { orig: 'f3', dest: 'e5', brush: 'red' },
      { orig: 'f1', dest: 'c4', brush: 'green' },
    ]);

    fireEvent.click(screen.getAllByRole('button', { name: 'Try again from here' }).at(-1)!);
    await myTurn();
    expect(moves()).toBe('1. e4e52. Nf3Nc6');
    expect(screen.getByRole('button', { name: 'Take back' }).hasAttribute('disabled')).toBe(true);
  });

  it('a stopped game can go on, and its review starts afresh', async () => {
    setup();
    await start();
    await play('e2e4');
    await waitFor(() => expect(moves()).toBe('1. e4e5'));
    click('Stop and review');
    await screen.findByTestId('sparring-review');
    click('Continue this game');
    expect(loadSparringSession()!.review).toBeNull();
    await play('g1f3');
    await waitFor(() => expect(moves()).toBe('1. e4e52. Nf3Nc6'));
  });

  it('adds the better move to the repertoire for this opponent, once', async () => {
    const { onSaveRepertoire } = setup({
      evaluate: evaluator(['e4', 'e5', 'Nf3', 'Nc6', 'Nxe5'], { [normalizeFen(fenAfter('e4', 'e5', 'Nf3', 'Nc6'))]: 'f1c4' }),
    });
    await start();
    for (const uci of ['e2e4', 'g1f3', 'f3e5']) await play(uci);
    click('Stop and review');
    fireEvent.click(await screen.findByRole('button', { name: 'Add 3. Bc4 to my repertoire' }));
    expect(onSaveRepertoire).toHaveBeenCalledTimes(1);
    const saved = onSaveRepertoire.mock.calls[0]![0];
    expect(saved).toMatchObject({ id: 'prep-chesscom-rival-w', name: 'Prep vs Rival', color: 'w' });
    expect(saved.nodes[normalizeFen(fenAfter('e4', 'e5', 'Nf3', 'Nc6'))]!.edges.map((e) => e.san)).toEqual(['Bc4']);
    expect(screen.queryByRole('button', { name: /to my repertoire/ })).toBeNull();
    expect(screen.getByText('Added to your repertoire against Rival')).toBeTruthy();
  });

  it('asks for the piece when a pawn promotes', async () => {
    const { asked } = setup();
    await start();
    const answers = ['b7b5', 'a7a6', 'c8b7', 'b8c6'];
    for (const [i, uci] of ['a2a4', 'a4b5', 'b5a6', 'a6b7'].entries()) {
      await play(uci);
      const moved = loadSparringSession()!.game.moves.length;
      await waitFor(() => expect(asked.at(-1)?.fen).toBe(loadSparringSession()!.game.moves[moved - 1]!.fenAfter));
      await act(async () => asked.at(-1)!.answer(answers[i]!));
    }
    await play('b7a8');
    const token = board.props.resetToken!;
    click('Cancel');
    expect(board.props.resetToken).toBeGreaterThan(token); // the pawn goes back
    await play('b7a8');
    click('Promote to knight');
    expect(moves()).toContain('bxa8=N');
  });

  it('copies the PGN, or shows it where the browser forbids that', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
    vi.stubGlobal('navigator', { ...globalThis.navigator, clipboard: { writeText } });
    setup();
    await start();
    await play('e2e4');
    await waitFor(() => expect(moves()).toBe('1. e4e5'));
    click('Stop and review');
    click('Copy PGN');
    await screen.findByRole('button', { name: 'PGN copied' });
    expect(writeText.mock.calls[0]![0]).toContain('1. e4 e5 *');
    writeText.mockRejectedValue(new Error('not allowed'));
    click('PGN copied');
    expect(((await screen.findByLabelText('PGN of the game')) as HTMLTextAreaElement).value).toContain('1. e4 e5 *');
    vi.unstubAllGlobals();
  });

  it('does not start without games for that color', async () => {
    setup();
    await screen.findByText('12 games by Rival as Black');
    click('Black');
    await screen.findByText('No downloaded games by Rival as White');
    expect(screen.getByRole('button', { name: 'Start the game' }).hasAttribute('disabled')).toBe(true);
  });
});
