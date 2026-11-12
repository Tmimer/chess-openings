/**
 * Stockfish visual move-diff engine.  STUB (Phase 0) — implementation owned by a later phase.
 *
 * Invariant #4: compute a 4-ply Stockfish continuation for BOTH branches; red arrow = the
 * opponent's immediate PV[0] refutation of the mistake, green arrow = the book move, and a
 * square-diff overlay (piece occupation, castling rights, attacked squares) after 4 plies.
 * The engine itself runs in `src/workers/stockfish.worker.ts` (added in a later phase).
 */
import type { MoveDiffResult, NormalizedFen } from './types';

export interface DiffMovesOptions {
  /** Continuation length in plies. Defaults to 4. */
  plies?: number;
  signal?: AbortSignal;
}

/**
 * Compare the user's move with the book move from `fen`.
 * @param fen position before either move (normalized 4-field FEN)
 */
export function diffMoves(
  _fen: NormalizedFen,
  _userMoveUci: string,
  _bookMoveUci: string,
  _opts?: DiffMovesOptions,
): Promise<MoveDiffResult> {
  throw new Error('not implemented: diffMoves');
}
