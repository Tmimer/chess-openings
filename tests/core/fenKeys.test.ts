/** CONTRACTS.md 2.1: the en-passant square is part of a key only if the capture is really possible. */
import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import { normalizeFen } from '../../src/core/pgnCompiler';
import { toNormalizedFen } from '../../src/core/types';

const epOf = (fen: string) => normalizeFen(fen).split(' ')[3];

/** Small deterministic random number generator. */
function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    return s / 2_147_483_648;
  };
}

describe('en-passant square in position keys', () => {
  it.each([
    ['nobody stands next to the pawn', 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1', '-'],
    ['only an own pawn stands next to it', '4k3/8/8/8/3PP3/8/8/4K3 b - d3 0 1', '-'],
    ['the capture is possible', 'rnbqkbnr/ppp1pppp/8/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3', 'd6'],
    ['Black can capture', 'rnbqkbnr/ppp1pppp/8/8/3pP3/5N2/PPPP1PPP/RNBQKB1R b KQkq e3 0 3', 'e3'],
    // Both pawns leave the rank and open it to the rook.
    ['it would expose the king along the rank', '4k3/8/8/KPp4r/8/8/8/8 w - c6 0 2', '-'],
    ['the same without the rook', '4k3/8/8/KPp5/8/8/8/8 w - c6 0 2', 'c6'],
    ['the capturing pawn is pinned on its file', '4r1k1/8/8/3pP3/8/8/8/4K3 w - d6 0 2', '-'],
    ['the capturing pawn is pinned on a diagonal it leaves', '6k1/8/1b6/8/3pP3/8/5K2/8 b - e3 0 2', 'e3'],
    ['the capturing pawn is pinned by a bishop', '8/6b1/8/3pP3/3K4/8/8/6k1 w - d6 0 2', '-'],
    ['the king is in check from another piece', '4k3/8/8/3pP3/8/8/4r3/4K3 w - d6 0 2', '-'],
    ['capturing removes the checking pawn', '4k3/8/8/3pP3/2K5/8/8/8 w - d6 0 2', 'd6'],
    ['one of two capturers is pinned, the other is not', '4r1k1/8/8/2PpP3/8/8/8/4K3 w - d6 0 2', 'd6'],
    ['the square makes no sense (wrong rank)', '4k3/8/8/8/8/8/8/4K3 w - e3 0 1', '-'],
    ['the square makes no sense (no pawn)', '4k3/8/8/4P3/8/8/8/4K3 w - d6 0 1', '-'],
  ])('%s', (_name, fen, expected) => {
    expect(epOf(fen)).toBe(expected);
    expect(toNormalizedFen(fen)).toBe(normalizeFen(fen));
  });

  it('gives a position one key, whatever the counters and however the square was written', () => {
    const rand = seeded(7);
    let legalCaptures = 0;
    const samples: Array<[written: string, key: string]> = [];
    for (let game = 0; game < 14; game += 1) {
      const board = new Chess();
      for (let ply = 0; ply < 50 && !board.isGameOver(); ply += 1) {
        const moves = board.moves();
        // Prefer pawn moves: they are what produces en-passant squares.
        const pawns = moves.filter((m) => /^[a-h]/.test(m));
        const pool = pawns.length > 0 && rand() < 0.7 ? pawns : moves;
        const move = board.move(pool[Math.floor(rand() * pool.length)]!);

        const [placement, turn, castling] = board.fen().split(' ');
        const passed = move.isBigPawn() ? `${move.to[0]}${move.color === 'w' ? 3 : 6}` : '-';
        const capture = move.isBigPawn() && board.moves({ verbose: true }).some((m) => m.isEnPassant());
        if (capture) legalCaptures += 1;
        const key = `${placement} ${turn} ${castling} ${capture ? passed : '-'}`;
        // As written by tools that set the square after every double step, with any counters.
        samples.push([`${placement} ${turn} ${castling} ${passed} ${ply} ${1 + (ply >> 1)}`, key]);
        samples.push([board.fen(), key]);
      }
    }
    expect(samples.filter(([written, key]) => toNormalizedFen(written) !== key)).toEqual([]);
    expect(legalCaptures).toBeGreaterThan(5); // the interesting case did come up
  });
});
