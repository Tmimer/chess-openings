/** Leak scans that end (E2E_BUGS.md P0-4) and date ranges that count games (P1-6). */
import { describe, expect, it, vi } from 'vitest';
import {
  createEmptyPersonalBook,
  indexGamesBatch,
  personalBookSince,
  scanPersonalBookForVenomTasks,
} from '../../src/core/personalBookEngine';
import { DEFAULT_MAX_SCANNED_POSITIONS } from '../../src/core/personalBookEngine';
import { normalizeFen, STANDARD_START_FEN } from '../../src/core/pgnCompiler';
import type { NormalizedFen, PersonalBook, VenomConfig } from '../../src/core/types';

const CONFIG: VenomConfig = {
  ratings: [2000], speeds: ['blitz'], style: 'venomous', minOpponentFreq: 0.05, minSurpriseFreq: 0.015,
  maxSurpriseFreq: 0.15, maxEvalDropCp: 35, maxDepthPlies: 6, minCandidateGames: 500,
};
const ROOT = normalizeFen(STANDARD_START_FEN);

/** A strong player: many well-known positions and nothing to criticise, so no task ever ends the scan. */
function strongPlayersBook(positions: number): PersonalBook {
  const book = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
  const move = { uci: 'e2e4', san: 'e4', nextFen: ROOT, games: 100, wins: 80, draws: 10, losses: 10, lastPlayedMs: 1, avgOpponentRating: 2500 };
  for (let i = 0; i < positions; i += 1) {
    const fen = `${ROOT} ${i}` as NormalizedFen; // distinct keys are all that matters here
    book.nodes[fen] = { fen, turn: 'w', totalGames: 1000 - i, wins: 800, draws: 100, losses: 100, playerMoves: { e2e4: move }, opponentMoves: {} };
  }
  return book;
}
const explorer = async () => ({
  white: 9_000, draws: 1_000, black: 5_000, moves: [{ uci: 'e2e4', san: 'e4', white: 9_000, draws: 1_000, black: 5_000 }],
});
const engine = async () => ({ multiPvEvalsCp: [0, -50, -90], evalDropCp: 0, evalCp: 0 });

describe('a leak scan', () => {
  it('looks at a limited number of positions, however few tasks it finds', async () => {
    const lookedAt = vi.fn(explorer);
    const progress: Array<[number, number]> = [];
    const tasks = await scanPersonalBookForVenomTasks(strongPlayersBook(500), lookedAt, engine, CONFIG, {
      onProgress: ({ scanned, total }) => progress.push([scanned, total]),
    });
    expect(tasks).toEqual([]);
    expect(lookedAt).toHaveBeenCalledTimes(DEFAULT_MAX_SCANNED_POSITIONS);
    expect(progress.at(-1)).toEqual([DEFAULT_MAX_SCANNED_POSITIONS, DEFAULT_MAX_SCANNED_POSITIONS]);
    expect(progress.map(([n]) => n)).toEqual(progress.map((_, i) => i + 1));
  });

  it('checks only the most played candidates of a position with the engine', async () => {
    const searched = vi.fn(engine);
    const ucis = ['a2a3', 'b2b3', 'c2c3', 'd2d3', 'e2e3', 'f2f3', 'g2g3', 'h2h3', 'a2a4', 'e2e4'];
    const moves = ucis.map((uci, i) => ({ uci, san: '', white: 1_000 * (i + 1), draws: 0, black: 500 }));
    await scanPersonalBookForVenomTasks(strongPlayersBook(1), async () => ({ white: 0, draws: 0, black: 0, moves }), searched, CONFIG);
    const candidates = new Set(searched.mock.calls.map((c) => (c as unknown[])[1]));
    expect(candidates).toEqual(new Set(['e2e4', 'a2a4', 'h2h3', 'g2g3', 'f2f3', 'e2e3']));
  });

  it('stops when told to, and tells the engine', async () => {
    const controller = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    let positions = 0;
    const scan = scanPersonalBookForVenomTasks(
      strongPlayersBook(50),
      async () => {
        positions += 1;
        if (positions === 3) controller.abort();
        return explorer();
      },
      async (_fen, _uci, context) => {
        seen.push(context?.signal);
        return engine();
      },
      CONFIG,
      { signal: controller.signal },
    );
    await expect(scan).rejects.toMatchObject({ name: 'AbortError' });
    expect(positions).toBe(3);
    expect(seen.every((s) => s === controller.signal)).toBe(true);
  });
});

describe('a date range', () => {
  const pgn = (date: string, result: string, moves: string) =>
    `[White "Hero"]\n[Black "X"]\n[UTCDate "${date}"]\n[Result "${result}"]\n\n${moves} ${result}`;
  const book = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
  indexGamesBatch(
    [
      pgn('2014.12.05', '0-1', '1. e4 e5 2. Nf3'),
      pgn('2025.01.31', '1-0', '1. e4 c5'),
      pgn('2026.11.01', '1-0', '1. e4 e5 2. Bc4'),
      pgn('2026.12.19', '1/2-1/2', '1. e4 e5 2. Bc4'),
      pgn('2020.05.05', '1-0', '1. d4 d5'),
      '[White "Hero"]\n[Black "X"]\n[Result "1-0"]\n\n1. e4 1-0', // no date
    ],
    book,
  );
  const root = (b: PersonalBook) => b.nodes[ROOT]!;
  const counts = (b: PersonalBook, uci: string) => {
    const m = root(b).playerMoves[uci];
    return m && [m.games, m.wins, m.draws, m.losses];
  };

  it('counts the games of those months only', () => {
    expect(book.hasMonthlyCounts).toBe(true);
    expect(counts(book, 'e2e4')).toEqual([5, 3, 1, 1]);
    const recent = personalBookSince(book, '2026/11');
    expect(counts(recent, 'e2e4')).toEqual([2, 1, 1, 0]);
    expect(counts(recent, 'd2d4')).toBeUndefined();
    expect(root(recent)).toMatchObject({ totalGames: 2, wins: 1, draws: 1, losses: 0 });
    expect(recent.totalGamesIndexed).toBe(2);
    const afterE4E5 = recent.nodes[normalizeFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2')]!;
    expect(Object.keys(afterE4E5.playerMoves)).toEqual(['f1c4']);
    expect(Object.keys(recent.nodes).length).toBeLessThan(Object.keys(book.nodes).length);
  });

  it('agrees with a book built from just those games', () => {
    const only = createEmptyPersonalBook({ username: 'Hero', platform: 'chesscom', color: 'w' });
    indexGamesBatch([pgn('2026.11.01', '1-0', '1. e4 e5 2. Bc4'), pgn('2026.12.19', '1/2-1/2', '1. e4 e5 2. Bc4')], only);
    const recent = personalBookSince(book, '2026/11');
    for (const node of Object.values(only.nodes)) {
      for (const [uci, stat] of Object.entries({ ...node.playerMoves, ...node.opponentMoves })) {
        const same = recent.nodes[node.fen]!;
        const found = same.playerMoves[uci] ?? same.opponentMoves[uci];
        expect([found!.games, found!.wins, found!.draws]).toEqual([stat.games, stat.wins, stat.draws]);
      }
    }
  });

  it('leaves the book itself alone, and keeps recent moves of books without monthly counts', () => {
    const before = JSON.stringify(book);
    const old = structuredClone(book);
    for (const n of Object.values(old.nodes)) for (const m of [...Object.values(n.playerMoves), ...Object.values(n.opponentMoves)]) delete m.months;
    const recent = personalBookSince(old, '2026/11');
    expect(counts(recent, 'e2e4')).toEqual([5, 3, 1, 1]);
    expect(counts(recent, 'd2d4')).toBeUndefined();
    expect(JSON.stringify(book)).toBe(before);
  });
});
