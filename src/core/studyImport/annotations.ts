/** Conversion between the study-import and the stored (chessground) annotation shapes. */
import type { BoardAnnotation } from '../../types/contracts';
import type { ArrowBrush, BoardAnnotation as StoredAnnotation } from '../types';

const COLORS: readonly string[] = ['green', 'red', 'blue', 'yellow'];
const toColor = (brush: string): ArrowBrush => (COLORS.includes(brush) ? (brush as ArrowBrush) : 'green');

export function emptyAnnotations(): BoardAnnotation {
  return { arrows: [], squares: [] };
}

/** Stored -> contract. Brushes chessground knows but the contract doesn't become green. */
export function toContractAnnotations(stored: StoredAnnotation): BoardAnnotation {
  return {
    arrows: stored.arrows.map((a) => ({ from: a.orig, to: a.dest, color: toColor(a.brush) })),
    squares: stored.circles.map((c) => ({ square: c.square, color: toColor(c.brush) })),
  };
}

/** Contract -> stored. */
export function toStoredAnnotations(contract: BoardAnnotation): StoredAnnotation {
  return {
    arrows: contract.arrows.map((a) => ({ orig: a.from, dest: a.to, brush: a.color })),
    circles: contract.squares.map((s) => ({ square: s.square, brush: s.color })),
  };
}

/** Like {@link mergeAnnotations} for the stored shape; keeps any chessground brush as it is. */
export function mergeStoredAnnotations(a: StoredAnnotation, b: StoredAnnotation): StoredAnnotation {
  const arrows = new Map([...a.arrows, ...b.arrows].map((x) => [`${x.orig}${x.dest}${x.brush}`, x]));
  const circles = new Map([...a.circles, ...b.circles].map((x) => [`${x.square}${x.brush}`, x]));
  return { arrows: [...arrows.values()], circles: [...circles.values()] };
}

/** Union without duplicates; `a` comes first. */
export function mergeAnnotations(a: BoardAnnotation, b: BoardAnnotation): BoardAnnotation {
  const arrows = new Map([...a.arrows, ...b.arrows].map((x) => [`${x.from}${x.to}${x.color}`, x]));
  const squares = new Map([...a.squares, ...b.squares].map((x) => [`${x.square}${x.color}`, x]));
  return { arrows: [...arrows.values()], squares: [...squares.values()] };
}
