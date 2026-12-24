import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Chess } from 'chess.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PositionEvaluator } from '../../core/engineEvaluator';
import { inlineGameIndexer } from '../../core/gameIndexer';
import { normalizeFen } from '../../core/pgnCompiler';
import { VenomRepDB } from '../../db';
import { OpponentPrep } from './OpponentPrep';

const now = new Date();
const month = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

/** `n` drawn Chess.com games with the opponent as Black. */
function games(moves: string, timeClass: string, n: number) {
  return Array.from({ length: n }, (_, i) => ({
    url: `https://www.chess.com/game/live/${timeClass}-${moves.length}-${i}`,
    pgn: `[White "someone"]\n[Black "rival"]\n[Result "1/2-1/2"]\n\n${moves} 1/2-1/2`,
    time_class: timeClass,
    rules: 'chess',
    end_time: Math.floor(now.getTime() / 1000),
    white: { username: 'someone', result: 'agreed' },
    black: { username: 'rival', result: 'agreed' },
  }));
}

function chessComFetch(list: unknown[]) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const body = String(input).endsWith('/archives')
      ? { archives: [`https://api.chess.com/pub/player/rival/games/${month}`] }
      : { games: list };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}

/** Level everywhere, except that the side to move is winning after `1. e4 e5 2. Nf3 f6`. */
const evaluate: PositionEvaluator = async (fen) => {
  const board = new Chess();
  for (const m of ['e4', 'e5', 'Nf3', 'f6']) board.move(m);
  const scoreCp = normalizeFen(fen) === normalizeFen(board.fen()) ? 250 : 0;
  const bestMoveUci = new Chess(fen).moves({ verbose: true })[0]!.lan;
  return { scoreCp, bestMoveUci, lines: [{ multipv: 1, scoreCp }] } as never;
};

let dbSeq = 0;
function setup(
  list: unknown[],
  database = new VenomRepDB(`opponent-prep-test-${++dbSeq}`),
  engine: PositionEvaluator = evaluate,
) {
  const fetchFn = chessComFetch(list);
  render(
    <OpponentPrep
      repertoires={[]}
      onInjectAndDrill={vi.fn()}
      database={database}
      evaluate={engine}
      createIndexerFn={() => inlineGameIndexer}
      fetchFn={fetchFn}
    />,
  );
  return { fetchFn, database };
}

function search() {
  fireEvent.change(screen.getByLabelText("Opponent's username"), { target: { value: 'rival' } });
  fireEvent.click(screen.getByRole('button', { name: 'Show what they play' }));
}

afterEach(cleanup);

describe('OpponentPrep', () => {
  it('says how often each line comes up and how often they play the mistake', async () => {
    setup([...games('1. e4 e5 2. Nf3 f6', 'blitz', 24), ...games('1. e4 c5 2. Nf3 d6', 'blitz', 16)]);
    search();
    const line = await screen.findByTestId('opponent-target');
    expect(line.textContent).toContain('Comes up in 60% of games if you play these moves.');
    expect(line.textContent).toContain('They play f6 100% of the time here (24 games), and it loses 2.5 pawns.');
  });

  it('counts only the chosen time controls', async () => {
    setup([...games('1. e4 e5 2. Nf3 f6', 'bullet', 30), ...games('1. e4 c5 2. Nf3 d6', 'blitz', 12)]);
    search();
    const usual = await screen.findByTestId('opponent-usual-moves');
    expect(usual.textContent).toContain('From 12 games as Black');
    expect(usual.textContent).not.toContain('e5');
  });

  it('shows their usual moves with percentages and game counts, and says when there is no mistake', async () => {
    setup([...games('1. e4 e5 2. Nf3 Nc6', 'blitz', 15), ...games('1. e4 c5 2. Nf3 d6', 'rapid', 5)]);
    search();
    const mistakes = await screen.findByTestId('opponent-mistakes');
    expect(mistakes.textContent).toContain('Nothing worth preparing');
    expect(screen.queryByTestId('opponent-target')).toBeNull();
    const usual = screen.getByTestId('opponent-usual-moves');
    expect(usual.textContent).toContain('After 1. e4 (20 games)');
    expect(within(usual).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'e5 75% (15)',
      'c5 25% (5)',
      'Nc6 100% (15)',
    ]);
  });

  it('shows their usual moves above the mistakes too', async () => {
    setup(games('1. e4 e5 2. Nf3 f6', 'blitz', 24));
    search();
    const mistakes = await screen.findByTestId('opponent-mistakes');
    expect(within(mistakes).getAllByTestId('opponent-target')).toHaveLength(1);
    const usual = screen.getByTestId('opponent-usual-moves');
    expect(usual.textContent).toContain('e5 100% (24)');
    expect(usual.compareDocumentPosition(mistakes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('marks the move that is on the board', async () => {
    setup([...games('1. e4 e5', 'blitz', 15), ...games('1. e4 c5', 'blitz', 5)]);
    search();
    await screen.findByTestId('opponent-mistakes');
    const e5 = screen.getByRole('button', { name: /^e5/ });
    const c5 = screen.getByRole('button', { name: /^c5/ });
    expect(e5.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(c5);
    expect(c5.getAttribute('aria-pressed')).toBe('true');
    expect(e5.getAttribute('aria-pressed')).toBe('false');
  });

  it('shows their usual moves before the engine is done, and keeps them after Stop', async () => {
    const never: PositionEvaluator = (_fen, signal) =>
      new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
    setup(games('1. e4 e5 2. Nf3 f6', 'blitz', 24), undefined, never);
    search();
    expect((await screen.findByTestId('opponent-usual-moves')).textContent).toContain('e5 100% (24)');
    expect(screen.queryByTestId('opponent-mistakes')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await screen.findByText(/^Stopped before the search/);
    expect(screen.getByTestId('opponent-usual-moves').textContent).toContain('e5 100% (24)');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('downloads again when the stored games were saved before the time controls were applied', async () => {
    const list = games('1. e4 e5 2. Nf3 Nc6', 'blitz', 12);
    const { fetchFn, database } = setup(list);
    search();
    await screen.findByTestId('opponent-usual-moves');
    const stored = (await database.opponentBooks.get('chesscom-rival-b'))!;
    expect(stored.speedsApplied).toBe(true);
    cleanup();

    // An old book: twice the games, and no mark.
    const { speedsApplied: _, ...old } = stored;
    await database.opponentBooks.put({ ...old, totalGamesIndexed: 24, sealedArchiveMonths: [month] });
    setup(list, database);
    search();
    await screen.findByTestId('opponent-usual-moves');
    await waitFor(async () =>
      expect(await database.opponentBooks.get('chesscom-rival-b')).toMatchObject({
        speedsApplied: true,
        totalGamesIndexed: 12,
      }),
    );
    expect(fetchFn).toHaveBeenCalled();
  });
});
