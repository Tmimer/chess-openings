import { describe, expect, it } from 'vitest';
import {
  applyUci,
  destsForUci,
  formatCp,
  isPromotionMove,
  legalDests,
  pvToSan,
  toFullFen,
  turnOf,
  uciToSan,
} from './chessUtils';
import {
  annotationToShapes,
  buildAutoShapes,
  diffToHighlights,
  hintHighlight,
  safeBrush,
  squarePosition,
  uciToArrow,
} from './shapes';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -';

describe('chessUtils', () => {
  it('pads 4-field FENs and detects the side to move', () => {
    expect(toFullFen(START)).toBe(`${START} 0 1`);
    expect(toFullFen(`${START} 3 9`)).toBe(`${START} 3 9`);
    expect(turnOf(START)).toBe('w');
    expect(turnOf('8/8/8/8/8/8/8/K6k b - -')).toBe('b');
  });

  it('computes legal destinations', () => {
    const d = legalDests(START);
    expect(d.get('e2')).toEqual(['e3', 'e4']);
    expect(d.get('g1')?.sort()).toEqual(['f3', 'h3']);
    expect(d.size).toBe(10); // 8 pawns + 2 knights
    expect(legalDests('garbage').size).toBe(0);
    expect([...destsForUci('e2e4')]).toEqual([['e2', ['e4']]]);
  });

  it('detects promotions and applies UCI moves', () => {
    const fen = '4k3/P7/8/8/8/8/8/4K3 w - -';
    expect(isPromotionMove(fen, 'a7', 'a8')).toBe(true);
    expect(isPromotionMove(START, 'e2', 'e4')).toBe(false);
    expect(applyUci(fen, 'a7a8q')).toContain('Q3k3');
    expect(applyUci(START, 'e2e5')).toBeNull();
    expect(applyUci(START, 'e2e4')).toMatch(/^rnbqkbnr\/pppppppp\/8\/8\/4P3\/8\/PPPP1PPP\/RNBQKBNR b KQkq/);
  });

  it('converts UCI to SAN and PVs with move numbers', () => {
    expect(uciToSan(START, 'g1f3')).toBe('Nf3');
    expect(uciToSan(START, 'zz')).toBe('zz');
    expect(pvToSan(START, ['e2e4', 'e7e5', 'g1f3'])).toEqual(['1.', 'e4', 'e5', '2.', 'Nf3']);
    const afterE4 = applyUci(START, 'e2e4')!;
    expect(pvToSan(afterE4, ['e7e5', 'g1f3'])).toEqual(['1...', 'e5', '2.', 'Nf3']);
    expect(pvToSan(START, ['e2e4', 'a1a8', 'e7e5'])).toEqual(['1.', 'e4', 'a1a8', 'e7e5']);
  });

  it('formats centipawns', () => {
    expect(formatCp(35)).toBe('+0.35');
    expect(formatCp(-120)).toBe('−1.20');
    expect(formatCp(0)).toBe('+0.00');
    expect(formatCp(100000)).toBe('+99.90');
  });
});

describe('shapes', () => {
  it('maps [%cal]/[%csl] annotations to chessground shapes', () => {
    const shapes = annotationToShapes({
      arrows: [{ orig: 'e2', dest: 'e4', brush: 'green' }],
      circles: [{ square: 'd5', brush: 'red' }, { square: 'c3', brush: 'mystery' }],
    });
    expect(shapes).toEqual([
      { orig: 'd5', brush: 'red' },
      { orig: 'c3', brush: 'green' }, // unknown brush falls back to green
      { orig: 'e2', dest: 'e4', brush: 'green' },
    ]);
    expect(annotationToShapes(undefined)).toEqual([]);
    expect(safeBrush('paleBlue')).toBe('paleBlue');
  });

  it('builds a green book arrow, red refutation arrow, and blue/slate MultiPV arrows', () => {
    const shapes = buildAutoShapes({
      bookMoveUci: 'e2e4',
      refutationMoveUci: 'd8h4',
      enginePvMovesUci: ['g1f3', 'f1c4', 'd2d4'],
    });
    expect(shapes).toEqual([
      { orig: 'e2', dest: 'e4', brush: 'green' },
      { orig: 'd8', dest: 'h4', brush: 'red' },
      { orig: 'g1', dest: 'f3', brush: 'blue' },
      { orig: 'f1', dest: 'c4', brush: 'paleGrey' },
      { orig: 'd2', dest: 'd4', brush: 'paleGrey' },
    ]);
  });

  it('ignores malformed UCI and de-duplicates identical shapes', () => {
    expect(uciToArrow('nope', 'red')).toBeNull();
    expect(uciToArrow(undefined, 'red')).toBeNull();
    expect(uciToArrow('e7e8q', 'green')).toEqual({ orig: 'e7', dest: 'e8', brush: 'green' });
    const shapes = buildAutoShapes({
      annotation: { arrows: [{ orig: 'e2', dest: 'e4', brush: 'green' }], circles: [] },
      bookMoveUci: 'e2e4',
    });
    expect(shapes).toHaveLength(1);
  });

  it('builds the pulsing hint and square-diff highlights', () => {
    expect(hintHighlight('e2')).toEqual([{ square: 'e2', kind: 'hint' }]);
    expect(hintHighlight(undefined)).toEqual([]);
    expect(
      diffToHighlights([
        { square: 'e4', status: 'gained-control' },
        { square: 'f7', status: 'lost-control' },
        { square: 'd5', status: 'opponent-outpost' },
        { square: 'h2', status: 'material-lost' },
        { square: 'e4', status: 'lost-control' },
      ]),
    ).toEqual([
      { square: 'e4', kind: 'lost-control' },
      { square: 'f7', kind: 'lost-control' },
      { square: 'd5', kind: 'opponent-outpost' },
      { square: 'h2', kind: 'material-lost' },
    ]);
    expect(diffToHighlights(undefined)).toEqual([]);
  });

  it('positions squares for both orientations', () => {
    expect(squarePosition('a1', 'w')).toEqual({ left: 0, top: 87.5 });
    expect(squarePosition('h8', 'w')).toEqual({ left: 87.5, top: 0 });
    expect(squarePosition('a1', 'b')).toEqual({ left: 87.5, top: 0 });
    expect(squarePosition('h8', 'b')).toEqual({ left: 0, top: 87.5 });
    expect(squarePosition('e4', 'w')).toEqual({ left: 50, top: 50 });
  });
});
