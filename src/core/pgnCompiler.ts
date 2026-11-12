/**
 * PGN <-> Repertoire compiler.  STUB (Phase 0) — implementation owned by a later phase.
 * Contract types live in `./types`; do not redefine them here.
 */
import { toNormalizedFen } from './types';
import type { Color, Repertoire } from './types';

/**
 * Alias of `toNormalizedFen`. Phase 1 adds the legal en-passant check in ONE place
 * (`types.ts`); both names then pick it up automatically.
 */
export const normalizeFen = toNormalizedFen;

/** Serialize a repertoire (all lines, comments, NAGs, annotations) to PGN text. */
export function compileRepertoireToPgn(_repertoire: Repertoire): string {
  throw new Error('not implemented: compileRepertoireToPgn');
}

/** Parse PGN text (variations included) into a transposition-merged repertoire DAG. */
export function parsePgnToRepertoire(
  _pgn: string,
  _opts: { id: string; name: string; color: Color },
): Repertoire {
  throw new Error('not implemented: parsePgnToRepertoire');
}
