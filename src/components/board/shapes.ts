/**
 * Pure builders that turn domain data into chessground shapes and square overlays.
 *  a) PGN [%cal]/[%csl] annotations    -> autoShapes (arrows / circles)
 *  b) hintOriginSquare                 -> pulsing yellow square highlight
 *  c) bookMoveUci / refutationMoveUci  -> green / red arrows
 *  d) 4-ply square diffs               -> coloured square highlights
 */
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import type { BoardAnnotation, Color, MoveDiffResult } from '../../core/types';

/** Brushes available in chessground's default `drawable.brushes`. */
const KNOWN_BRUSHES = new Set([
  'green',
  'red',
  'blue',
  'yellow',
  'paleBlue',
  'paleGreen',
  'paleGrey',
  'paleRed',
]);

const asKey = (s: string): Key => s as Key;

export function safeBrush(brush: string | undefined, fallback = 'green'): string {
  return brush && KNOWN_BRUSHES.has(brush) ? brush : fallback;
}

/** `[%cal]` arrows and `[%csl]` circles -> shapes. */
export function annotationToShapes(annotation: BoardAnnotation | undefined): DrawShape[] {
  if (!annotation) return [];
  return [
    ...annotation.circles.map((c) => ({ orig: asKey(c.square), brush: safeBrush(c.brush) })),
    ...annotation.arrows.map((a) => ({ orig: asKey(a.orig), dest: asKey(a.dest), brush: safeBrush(a.brush) })),
  ];
}

/** An arrow for a UCI move (`e2e4`, `e7e8q`). Returns `null` for malformed UCI. */
export function uciToArrow(uci: string | undefined | null, brush: string): DrawShape | null {
  if (!uci || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return null;
  return { orig: asKey(uci.slice(0, 2)), dest: asKey(uci.slice(2, 4)), brush };
}

export interface ShapeInputs {
  /** `[%cal]/[%csl]` annotations of the book edge. */
  annotation?: BoardAnnotation;
  /** Green arrow. */
  bookMoveUci?: string | null;
  /** Red arrow: opponent's immediate PV[0] refutation of the user's mistake. */
  refutationMoveUci?: string | null;
  /** Live Stockfish MultiPV arrows: PV[1] in blue, PV[2]/PV[3] in faint slate ('paleGrey'). */
  enginePvMovesUci?: readonly (string | undefined)[];
}

/** All autoShapes for the board, de-duplicated by geometry+brush. Order: circles, annotation arrows, book, refutation, engine MultiPV. */
export function buildAutoShapes({
  annotation,
  bookMoveUci,
  refutationMoveUci,
  enginePvMovesUci,
}: ShapeInputs): DrawShape[] {
  const pvArrows = (enginePvMovesUci ?? [])
    .slice(0, 3)
    .map((uci, idx) => uciToArrow(uci, idx === 0 ? 'blue' : 'paleGrey'));

  const shapes = [
    ...annotationToShapes(annotation),
    uciToArrow(bookMoveUci, 'green'),
    uciToArrow(refutationMoveUci, 'red'),
    ...pvArrows,
  ].filter((s): s is DrawShape => s !== null);
  const seen = new Set<string>();
  return shapes.filter((s) => {
    const k = `${s.orig}${s.dest ?? ''}:${s.brush}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/* --------------------------- square highlights --------------------------- */

export type SquareHighlightKind =
  | 'hint'
  | 'gained-control'
  | 'lost-control'
  | 'opponent-outpost'
  | 'material-lost';

export interface SquareHighlight {
  square: string;
  kind: SquareHighlightKind;
}

/** Tailwind classes per highlight kind (yellow `hint` pulses). */
export const HIGHLIGHT_CLASS: Record<SquareHighlightKind, string> = {
  hint: 'bg-yellow-300/60 ring-4 ring-inset ring-yellow-300 animate-pulse',
  'gained-control': 'bg-sky-500/40 ring-2 ring-inset ring-sky-300/80',
  'lost-control': 'bg-orange-500/45 ring-2 ring-inset ring-orange-300/80',
  'opponent-outpost': 'bg-purple-600/45 ring-2 ring-inset ring-purple-300/80',
  'material-lost': 'bg-red-600/50 ring-2 ring-inset ring-red-300',
};

export const HIGHLIGHT_LABEL: Record<SquareHighlightKind, string> = {
  hint: 'Hint: move this piece',
  'gained-control': 'Control only your move gets',
  'lost-control': 'Control you give up (the book move gets it)',
  'opponent-outpost': 'Outpost for the opponent',
  'material-lost': 'Material lost',
};

/** Highlight for the hint origin square (pulsing yellow). */
export function hintHighlight(hintOriginSquare: string | null | undefined): SquareHighlight[] {
  return hintOriginSquare ? [{ square: hintOriginSquare, kind: 'hint' }] : [];
}

/** 4-ply square-diff overlay -> highlights (one per square; the last status wins). */
export function diffToHighlights(diffs: MoveDiffResult['squareDiffs'] | undefined): SquareHighlight[] {
  const bySquare = new Map<string, SquareHighlight>();
  for (const d of diffs ?? []) bySquare.set(d.square, { square: d.square, kind: d.status });
  return [...bySquare.values()];
}

/**
 * Position of a square as percentages of the board, for absolutely positioned overlays.
 * `orientation` is the colour at the bottom of the board.
 */
export function squarePosition(square: string, orientation: Color): { left: number; top: number } {
  const file = square.charCodeAt(0) - 97; // a=0
  const rank = Number(square[1]) - 1; // 1=0
  const col = orientation === 'w' ? file : 7 - file;
  const row = orientation === 'w' ? 7 - rank : rank;
  return { left: col * 12.5, top: row * 12.5 };
}

export function isValidSquare(square: string): boolean {
  return /^[a-h][1-8]$/.test(square);
}
