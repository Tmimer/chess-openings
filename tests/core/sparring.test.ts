import { Chess } from 'chess.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { PositionEvaluator } from '../../src/core/engineEvaluator';
import { addTargetsToRepertoire, lockedMoves, prepRepertoireId } from '../../src/core/opponentPrep';
import { compilePgnToRepertoire, normalizeFen, STANDARD_START_FEN } from '../../src/core/pgnCompiler';
import {
  applyBotReply,
  biggestMistake,
  bookEndPly,
  bookMoves,
  canTakeBack,
  checkMyMoves,
  chooseBookMove,
  continueGame,
  defaultStrength,
  gameFen,
  gamePgn,
  isMyTurn,
  loadSparringSession,
  myMoveBefore,
  newGame,
  playMyMove,
  prepReport,
  repertoireAddition,
  resign,
  restartFrom,
  saveSparringSession,
  SPARRING_STORAGE_KEY,
  stopGame,
  takeBack,
  usualOpponentRating,
  type BotSource,
  type SparringGame,
  type SparringSetup,
} from '../../src/core/sparring';
import type { PersonalBook } from '../../src/core/types';
import { createEmptyPersonalBook, indexGameIntoBook } from '../../src/workers/pgnIndexer.worker';

/** A book of the opponent's games, `[moves, games]`. */
function bookOf(color: 'w' | 'b', lines: Array<[string, number]>, rating?: number): PersonalBook {
  const book = createEmptyPersonalBook({ username: 'rival', platform: 'chesscom', color });
  const names = color === 'w' ? '[White "rival"]\n[Black "x"]' : '[White "x"]\n[Black "rival"]';
  const elo = rating ? `\n[WhiteElo "${rating}"]\n[BlackElo "${rating}"]` : '';
  for (const [moves, n] of lines) {
    for (let i = 0; i < n; i++) indexGameIntoBook(`${names}${elo}\n[Result "1/2-1/2"]\n\n${moves} 1/2-1/2`, book);
  }
  return book;
}

const fenAfter = (...moves: string[]) => {
  const board = new Chess();
  for (const m of moves) board.move(m);
  return board.fen();
};

const setup: SparringSetup = { opponent: 'rival', platform: 'chesscom', myColor: 'w', strength: 'club', usualOnly: false };

/** A game from SAN moves; the bot's are marked `book` unless `sources` says otherwise (in order). */
function gameOf(sans: string[], { myColor = 'w' as 'w' | 'b', sources = [] as BotSource[] } = {}): SparringGame {
  let game = newGame({ ...setup, myColor }, 1);
  let bot = 0;
  for (const san of sans) {
    const uci = new Chess(gameFen(game)).move(san).lan;
    const before = game;
    game = isMyTurn(game)
      ? playMyMove(game, uci)
      : applyBotReply(game, { seed: 1, fen: gameFen(game), uci, source: sources[bot++] ?? 'book', games: 5, total: 9 });
    expect(game).not.toBe(before);
  }
  return game;
}

describe('choosing their move', () => {
  const book = bookOf('b', [
    ['1. e4 e5', 60],
    ['1. e4 c5', 30],
    ['1. e4 e6', 10],
    ['1. e4 a6', 1],
  ]);
  const afterE4 = fenAfter('e4');

  it('plays each move about as often as they did', () => {
    const counts: Record<string, number> = {};
    const tries = 4000;
    for (let seed = 0; seed < tries; seed++) {
      const { san } = chooseBookMove(book, afterE4, { seed })!;
      counts[san] = (counts[san] ?? 0) + 1;
    }
    expect(Object.keys(counts).sort()).toEqual(['c5', 'e5', 'e6']); // never the single game with 1...a6
    expect(counts.e5! / tries).toBeCloseTo(0.6, 1);
    expect(counts.c5! / tries).toBeCloseTo(0.3, 1);
    expect(counts.e6! / tries).toBeCloseTo(0.1, 1);
  });

  it('gives the same answer for the same seed and position', () => {
    for (let seed = 0; seed < 20; seed++) {
      expect(chooseBookMove(book, afterE4, { seed })).toEqual(chooseBookMove(book, afterE4, { seed }));
    }
  });

  it('says how often a move was played, out of all their games in the position', () => {
    expect(bookMoves(book, afterE4)[0]).toEqual({ uci: 'e7e5', san: 'e5', games: 60, total: 101 });
  });

  it('plays only the most common move when asked to', () => {
    for (let seed = 0; seed < 50; seed++) {
      expect(chooseBookMove(book, afterE4, { seed, usualOnly: true })!.san).toBe('e5');
    }
  });

  it('uses moves played once if there is nothing else', () => {
    const rare = bookOf('b', [['1. d4 d5', 1], ['1. d4 f5', 1]]);
    const played = new Set(Array.from({ length: 60 }, (_, seed) => chooseBookMove(rare, fenAfter('d4'), { seed })!.san));
    expect([...played].sort()).toEqual(['d5', 'f5']);
  });

  it('finds their games again after a transposition', () => {
    const queens = bookOf('b', [['1. d4 Nf6 2. c4 e6 3. Nc3 Bb4', 5]]);
    const other = fenAfter('c4', 'e6', 'Nc3', 'Nf6', 'd4'); // another move order, other counters
    expect(chooseBookMove(queens, other, { seed: 3 })).toMatchObject({ san: 'Bb4', games: 5, total: 5 });
  });

  it('has no move out of book, for the wrong side, or when the stored move is impossible', () => {
    expect(chooseBookMove(book, fenAfter('h4'), { seed: 1 })).toBeNull();
    expect(chooseBookMove(book, STANDARD_START_FEN, { seed: 1 })).toBeNull(); // my move, not theirs
    const broken = structuredClone(book);
    const node = broken.nodes[normalizeFen(afterE4)]!;
    node.playerMoves = { e2e4: { ...node.playerMoves['e7e5']!, uci: 'e2e4' } };
    expect(chooseBookMove(broken, afterE4, { seed: 1 })).toBeNull();
  });
});

describe('strength', () => {
  it('follows the ratings of their opponents, and is Club without any', () => {
    expect(usualOpponentRating(bookOf('b', [['1. e4 e5', 3]], 2010))).toBe(2010);
    expect(usualOpponentRating(bookOf('b', [['1. e4 e5', 3]]))).toBeNull();
    expect([null, 900, 1600, 2010].map(defaultStrength)).toEqual(['club', 'easy', 'club', 'strong']);
  });
});

describe('the game', () => {
  it('refuses illegal moves, moves out of turn and a promotion without a piece', () => {
    const game = newGame(setup, 1);
    expect(playMyMove(game, 'e2e5')).toBe(game);
    const e4 = playMyMove(game, 'e2e4');
    expect(playMyMove(e4, 'e7e5')).toBe(e4);

    const promoting = gameOf(['a4', 'b5', 'axb5', 'a6', 'bxa6', 'Bb7', 'axb7', 'Nc6']);
    expect(playMyMove(promoting, 'b7a8')).toBe(promoting);
    const queen = playMyMove(promoting, 'b7a8q');
    expect(queen.moves.at(-1)!.san).toBe('bxa8=Q');
    expect(playMyMove(promoting, 'b7a8n').moves.at(-1)!.san).toBe('bxa8=N');
  });

  it('ignores a late reply, from before a takeback or from another game', () => {
    const game = playMyMove(newGame(setup, 1), 'e2e4');
    const reply = { seed: 1, fen: gameFen(game), uci: 'e7e5', source: 'engine' as const };
    expect(applyBotReply(game, reply).moves).toHaveLength(2);

    const other = playMyMove(takeBack(game), 'd2d4');
    expect(applyBotReply(takeBack(game), reply).moves).toHaveLength(0);
    expect(applyBotReply(other, reply)).toBe(other); // legal here, but meant for 1. e4
    expect(applyBotReply(playMyMove(newGame(setup, 2), 'e2e4'), reply).moves).toHaveLength(1);
    expect(applyBotReply(stopGame(game), reply).moves).toHaveLength(1);
    expect(applyBotReply(game, { ...reply, uci: '0000' })).toBe(game);
  });

  it('takes back my move together with the answer, or alone while the bot is thinking', () => {
    const game = gameOf(['e4', 'e5', 'Nf3', 'Nc6']);
    expect(takeBack(game).moves.map((m) => m.san)).toEqual(['e4', 'e5']);
    expect(takeBack(playMyMove(game, 'f1b5')).moves.map((m) => m.san)).toEqual(['e4', 'e5', 'Nf3', 'Nc6']);
    expect(canTakeBack(newGame(setup))).toBe(false);
    const black = gameOf(['e4'], { myColor: 'b' });
    expect(takeBack(black)).toBe(black); // the bot's first move stays
  });

  it('sees checkmate and threefold repetition', () => {
    const mated = gameOf(['f3', 'e5', 'g4', 'Qh4#']);
    expect(mated).toMatchObject({ status: 'over', outcome: { result: '0-1', reason: 'checkmate' } });
    const shuffle = ['Nf3', 'Nf6', 'Ng1', 'Ng8'];
    expect(gameOf([...shuffle, ...shuffle])).toMatchObject({
      status: 'over',
      outcome: { result: '1/2-1/2', reason: 'threefold repetition' },
    });
  });

  it('can be resigned, or stopped and continued', () => {
    const game = gameOf(['e4', 'e5'], {});
    expect(resign(game).outcome).toEqual({ result: '0-1', reason: 'you resigned' });
    expect(continueGame(stopGame(game))).toEqual(game);
    expect(continueGame(resign(game)).status).toBe('over');
  });

  it('starts again from a position, with a new seed, and never goes back before it', () => {
    const again = restartFrom(resign(gameOf(['e4', 'e5', 'Nf3', 'Nc6'])), 2, 77);
    expect(again).toMatchObject({ seed: 77, fromPly: 2, status: 'playing', opponent: 'rival' });
    expect(again.outcome).toBeUndefined();
    expect(again.moves.map((m) => m.san)).toEqual(['e4', 'e5']);
    expect(canTakeBack(again)).toBe(false);
    expect(takeBack(playMyMove(again, 'f2f4')).moves).toHaveLength(2);
  });

  it('writes a PGN', () => {
    const pgn = gamePgn(resign(gameOf(['e4', 'e5', 'Nf3'])), new Date(2026, 0, 5));
    expect(pgn).toContain('[Date "2026.01.05"]');
    expect(pgn).toContain('[White "Me"]\n[Black "rival (sparring bot)"]\n[Result "0-1"]');
    expect(pgn).toContain('\n\n1. e4 e5 2. Nf3 0-1\n');
    expect(compilePgnToRepertoire(pgn, 'x', 'w').color).toBe('w'); // can be read back
  });
});

describe('review', () => {
  it('finds where their games ended, not counting a gap closed by a transposition', () => {
    expect(bookEndPly(gameOf(['e4', 'e5', 'Nf3', 'Nc6']))).toBeNull();
    const left = gameOf(['e4', 'e5', 'h4', 'd5', 'h5', 'd4'], { sources: ['book', 'engine', 'engine'] });
    expect(bookEndPly(left)).toBe(3);
    expect(myMoveBefore(left, 3)).toBe(2);
    expect(bookEndPly(gameOf(['e4', 'e5', 'h4', 'd5', 'h5', 'd4'], { sources: ['book', 'engine', 'book'] }))).toBeNull();
    const black = gameOf(['a3', 'e5'], { myColor: 'b', sources: ['engine'] });
    expect(bookEndPly(black)).toBe(0);
    expect(myMoveBefore(black, 0)).toBeNull();
  });

  const general = compilePgnToRepertoire('1. e4 e5 2. Nf3 Nc6 3. Bb5 *', 'Spanish', 'w', { id: 'general' });
  const scotch = compilePgnToRepertoire('1. e4 e5 2. Nf3 Nc6 3. d4 *', 'Scotch', 'w', { id: 'scotch' });
  const prepId = prepRepertoireId('rival', 'chesscom', 'w');
  const prep = compilePgnToRepertoire('1. e4 e5 2. Nf3 Nc6 3. Bc4 *', 'Prep vs rival', 'w', { id: prepId });

  it('says where I left my repertoire and what it says there', () => {
    const game = gameOf(['e4', 'e5', 'Nf3', 'Nc6', 'd4']);
    expect(prepReport(game, [general])).toEqual({
      kind: 'left',
      ply: 4,
      said: [{ uci: 'f1b5', san: 'Bb5' }],
      repertoire: 'Spanish',
    });
    // Any repertoire of this color will do, but the one for this opponent has the last word.
    expect(prepReport(game, [general, scotch])).toEqual({ kind: 'followed' });
    expect(prepReport(game, [general, scotch, prep])).toMatchObject({ kind: 'left', said: [{ san: 'Bc4' }] });
    expect(prepReport(game, [{ ...general, color: 'b' }])).toEqual({ kind: 'none' });
  });

  it('says where my repertoire ran out', () => {
    expect(prepReport(gameOf(['e4', 'c5', 'Nf3', 'd6', 'd4']), [general])).toEqual({ kind: 'ended', ply: 2 });
    expect(prepReport(gameOf(['d4', 'd5']), [])).toEqual({ kind: 'none' });
  });

  it('looks only at my moves since "Try again from here"', () => {
    const again = playMyMove(restartFrom(gameOf(['d4', 'e5', 'dxe5', 'Nc6']), 4, 9), 'g1f3');
    expect(prepReport(gameOf(['d4', 'e5']), [general])).toMatchObject({ kind: 'left', ply: 0 });
    expect(prepReport(again, [general])).toEqual({ kind: 'none' });
  });

  /** The side to move is better by `scores[position]`, else it is level. The best move is `best[position]`. */
  function engine(scores: Record<string, number>, best: Record<string, string>): PositionEvaluator {
    return async (fen, signal) => {
      signal?.throwIfAborted();
      const key = normalizeFen(fen);
      const scoreCp = scores[key] ?? 0;
      const bestMoveUci = best[key] ?? new Chess(fen).moves({ verbose: true })[0]!.lan;
      return { scoreCp, bestMoveUci, pv: [bestMoveUci], lines: [{ multipv: 1, depth: 12, scoreCp, pv: [bestMoveUci] }] };
    };
  }
  const key = (...moves: string[]) => normalizeFen(fenAfter(...moves));

  it('finds my most expensive move and the better one', async () => {
    const game = gameOf(['e4', 'e5', 'Nf3', 'Nc6', 'a3', 'a6', 'Nxe5', 'Nxe5']);
    const evaluate = engine(
      { [key('e4', 'e5', 'Nf3', 'Nc6', 'a3')]: 60, [key('e4', 'e5', 'Nf3', 'Nc6', 'a3', 'a6', 'Nxe5')]: 290 },
      { [key('e4', 'e5', 'Nf3', 'Nc6', 'a3', 'a6')]: 'f1c4' },
    );
    const progress: string[] = [];
    const checks = await checkMyMoves(game, evaluate, { onProgress: (n, total) => progress.push(`${n}/${total}`) });
    expect(checks.map((c) => c.lossCp)).toEqual([0, 0, 60, 290]);
    expect(biggestMistake(game, checks)).toEqual({ ply: 6, lossCp: 290, bestUci: 'f1c4', bestSan: 'Bc4' });
    expect(progress).toEqual(['0/4', '1/4', '2/4', '3/4', '4/4']);
    expect(biggestMistake(game, checks.filter((c) => c.lossCp < 50))).toBeNull();
    // Only the moves of this try count.
    expect(biggestMistake({ ...game, fromPly: 8 }, checks)).toBeNull();
  });

  it('stops checking when aborted, and leaves out moves without an answer', async () => {
    const game = gameOf(['e4', 'e5', 'Nf3']);
    const controller = new AbortController();
    const running = checkMyMoves(game, engine({}, {}), {
      signal: controller.signal,
      onProgress: (n) => n === 1 && controller.abort(),
    });
    await expect(running).rejects.toThrow();
    expect(await checkMyMoves(game, async () => null)).toEqual([]);
  });

  describe('adding the better move to the repertoire', () => {
    const game = gameOf(['e4', 'e5', 'Nf3', 'Nc6', 'Nxe5', 'Nxe5']);
    const check = (ply: number, lossCp: number) => ({ ply, lossCp, bestUci: 'f1b5', bestSan: 'Bb5' });
    const mistake = check(4, 280);
    const checks = [check(0, 0), check(2, 10), mistake];
    const empty = compilePgnToRepertoire('1. e4 e5 2. Nf3 *', 'Short', 'w', { id: 'short' });

    it('offers the line when my repertoire has nothing there, and changes no move that is in it', () => {
      const line = repertoireAddition(game, mistake, checks, [empty])!;
      expect(line.map((m) => m.san)).toEqual(['e4', 'e5', 'Nf3', 'Nc6', 'Bb5']);
      expect(line.map((m) => m.mine)).toEqual([true, false, true, false, true]);

      const existing = compilePgnToRepertoire('1. e4 c5 2. c3 *', 'Prep vs rival', 'w', { id: prepId });
      const before = lockedMoves(existing);
      const { repertoire } = addTargetsToRepertoire({
        existing,
        targets: [{ line }],
        id: prepId,
        name: 'Prep vs rival',
        color: 'w',
      });
      const after = lockedMoves(repertoire);
      for (const [fen, uci] of before) expect(after.get(fen)).toBe(uci);
      expect(after.get(key('e4', 'e5', 'Nf3', 'Nc6'))).toBe('f1b5');
      for (const node of Object.values(repertoire.nodes)) {
        if (node.turn === 'w') expect(node.edges.length).toBeLessThanOrEqual(1);
      }
    });

    it('offers nothing where a repertoire of mine already has a move', () => {
      expect(repertoireAddition(game, mistake, checks, [empty, general])).toBeNull();
    });

    it('offers nothing after I left my repertoire, or after another bad move', () => {
      const d4 = compilePgnToRepertoire('1. d4 *', 'Queen pawn', 'w', { id: 'd4' });
      expect(repertoireAddition(game, mistake, checks, [d4])).toBeNull();
      expect(repertoireAddition(game, mistake, [check(0, 0), check(2, 120), mistake], [])).toBeNull();
      expect(repertoireAddition(game, mistake, [mistake], [])).toBeNull(); // the way there was not checked
      expect(repertoireAddition(game, mistake, checks, [])).not.toBeNull();
    });
  });
});

describe('the stored game', () => {
  afterEach(() => localStorage.clear());
  const session = { version: 1 as const, open: true, flipped: false, game: gameOf(['e4', 'e5', 'Nf3']), review: null };

  it('comes back as it was', () => {
    saveSparringSession(session);
    expect(loadSparringSession()).toEqual(session);
    saveSparringSession(null);
    expect(loadSparringSession()).toBeNull();
  });

  it('is dropped when it makes no sense', () => {
    for (const stored of [
      'nonsense',
      '{}',
      JSON.stringify({ ...session, version: 2 }),
      JSON.stringify({ ...session, game: { ...session.game, strength: 'huge' } }),
      JSON.stringify({ ...session, game: { ...session.game, moves: session.game.moves.slice(1) } }),
    ]) {
      localStorage.setItem(SPARRING_STORAGE_KEY, stored);
      expect(loadSparringSession(), stored.slice(0, 40)).toBeNull();
    }
  });
});
