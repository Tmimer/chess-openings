import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import { compilePgnToRepertoire, exportRepertoireToPgn, normalizeFen } from '../../../src/core/pgnCompiler';
import { parseStudyPgn } from '../../../src/core/studyImport';
import { flatten, shape, study } from './helpers';

const only = (chapter: Parameters<typeof study>[0]) => study(chapter).chapters[0]!;

describe('everything at once', () => {
  it('reads one chapter with every hard construct in it', () => {
    const { chapters } = parseStudyPgn(`[Event "מחקר: פרק 🐍"]
[Result "*"]
[Orientation "black"]

{ מבוא (intro) [not a tag] } 1. e4! {טוב מאוד (best) [by test] 🔥 [%csl  Gd4 , Re5,Yf7][%cal Ge2e4,Rd7d5 ,Bb8c6]} ; until the end of line ) } [
1... c5 $10 (1... e5 2. Nf3 (2. f4 $5 exf4 (2... d5 3. exd5 (3. Nf3?! dxe4 { four levels } ) e4) 3. Nf3) Nc6) 2. Nf3 ?! d6 *
`);
    expect(chapters).toHaveLength(1);
    const c = chapters[0]!;
    expect(c.warnings).toEqual([]);
    expect(c.title).toBe('מחקר: פרק 🐍');
    expect(c.introComment).toBe('מבוא (intro) [not a tag]');
    expect(shape(c.rootNodes)).toBe('e4 c5 (e5 Nf3 (f4 exf4 (d5 exd5 (Nf3 dxe4) e4) Nf3) Nc6) Nf3 d6');
    const e4 = c.rootNodes[0]!;
    expect(e4.comment).toBe('טוב מאוד (best) [by test] 🔥 until the end of line ) } [');
    expect(e4.nags).toEqual([1]);
    expect(e4.annotations).toEqual({
      squares: [
        { square: 'd4', color: 'green' },
        { square: 'e5', color: 'red' },
        { square: 'f7', color: 'yellow' },
      ],
      arrows: [
        { from: 'e2', to: 'e4', color: 'green' },
        { from: 'd7', to: 'd5', color: 'red' },
        { from: 'b8', to: 'c6', color: 'blue' },
      ],
    });
    expect(flatten(c.rootNodes).find((n) => n.san === 'dxe4')!.comment).toBe('four levels');
  });

  it('promotions with check and mate, for both sides, and both castlings', () => {
    const white = only({ headers: '[FEN "3bk3/4P3/8/8/8/8/8/R3K2R w KQ - 0 1"]', moves: '1. exd8=Q+ (1. O-O-O) (1. O-O) (1. 0-0-0+) Kxd8' });
    expect(white.warnings).toEqual([]);
    expect(white.rootNodes.map((n) => n.uci)).toEqual(['e7d8q', 'e1c1', 'e1g1']);
    const black = only({ headers: '[FEN "8/8/8/8/8/1k6/p6P/2K5 b - - 0 1"]', moves: '1... a1=N# (1... a1=Q+) 2. h4' });
    expect(black.warnings).toEqual([]);
    expect(black.rootNodes.map((n) => [n.san, n.ply])).toEqual([['a1=N', 2], ['a1=Q+', 2]]);
  });
});

describe('start positions', () => {
  const moves = '1. Kd2 Kd7';
  it.each([
    ['zero move number', '4k3/8/8/8/8/8/8/4K3 w - - 0 0'],
    ['dashes for the counters', '4k3/8/8/8/8/8/8/4K3 w - - - -'],
    ['no move number', '4k3/8/8/8/8/8/8/4K3 w - - 0'],
    ['no counters', '4k3/8/8/8/8/8/8/4K3 w - -'],
    ['extra spaces', '  4k3/8/8/8/8/8/8/4K3  w - -  0 1 '],
  ])('plays on from a FEN with %s', (_name, fen) => {
    const c = study({ headers: `[FEN "${fen}"]`, moves }).chapters[0]!;
    expect(c.warnings).toEqual([]);
    expect(shape(c.rootNodes)).toBe('Kd2 Kd7');
    expect(c.rootNodes[0]!.ply).toBe(1);
    expect(() => new Chess(c.startingFen)).not.toThrow();
    const rep = compilePgnToRepertoire(`[FEN "${fen}"]\n\n${moves} *`, 'R', 'w');
    expect(rep.rootFen).toBe(normalizeFen(c.startingFen));
  });
});

describe('compact PGN', () => {
  it('reads several headers on one line, and moves behind a header', () => {
    const { chapters } = parseStudyPgn(
      '[Event "S: One"] [Orientation "black"] [Result "*"]\n\n1. e4 e5 *\n\n[Event "S: Two"] 1. d4 d5 *',
    );
    expect(chapters.map((c) => [c.title, c.orientation, shape(c.rootNodes), c.warnings])).toEqual([
      ['One', 'black', 'e4 e5', []],
      ['Two', 'white', 'd4 d5', []],
    ]);
  });

  it('still reads quotes and brackets inside one header value', () => {
    const { chapters } = parseStudyPgn('[Event "S: [x "y"] z"]\n[ChapterName "a "b" [c]"]\n\n1. e4 *');
    expect(chapters[0]!.title).toBe('a "b" [c]');
  });
});

describe('comments in front of a move', () => {
  it('keeps text and drawings written before the first move of a variation', () => {
    const c = only('1. e4 e5 ( { The Sicilian: } { [%cal Rc7c5] } 1... c5 { sharp } ) 2. Nf3');
    const c5 = c.rootNodes[0]!.children[1]!;
    expect(c5.san).toBe('c5');
    expect(c5.comment).toBe('The Sicilian: sharp');
    expect(c5.annotations.arrows).toEqual([{ from: 'c7', to: 'c5', color: 'red' }]);
    expect(c.rootNodes[0]!.children[0]).not.toHaveProperty('comment');
  });
});

describe('generated games', () => {
  it('survives export and re-import, with comments, marks and drawings in place', () => {
    let seed = 99;
    const rand = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    const notes = ['טקסט בעברית', '🔥 (really) [yes]', 'plain; text', ''];
    const line = (board: Chess, depth: number, nested: number): string => {
      const out: string[] = [];
      for (let i = 0; i < depth && !board.isGameOver(); i += 1) {
        const options = board.moves();
        const fen = board.fen();
        const number = `${board.moveNumber()}${board.turn() === 'w' ? '.' : '...'}`;
        const pick = options[Math.floor(rand() * options.length)]!;
        board.move(pick);
        const note = notes[Math.floor(rand() * notes.length)]!;
        out.push(`${number} ${pick}${rand() < 0.2 ? ' $5' : ''}${note ? ` { ${note} [%csl Rd5] }` : ''}`);
        const other = options.find((m) => m !== pick);
        if (nested > 0 && other && rand() < 0.4) {
          const alt = new Chess(fen);
          alt.move(other);
          out.push(`( ${number} ${other} ${line(alt, 3, nested - 1)} )`);
        }
      }
      return out.join(' ');
    };
    for (let game = 0; game < 8; game += 1) {
      const pgn = `${line(new Chess(), 10, 4)} *`;
      const parsed = parseStudyPgn(pgn).chapters[0]!;
      expect(parsed.warnings).toEqual([]);

      const rep = compilePgnToRepertoire(pgn, 'G', 'w');
      const again = compilePgnToRepertoire(exportRepertoireToPgn(rep), 'G', 'w');
      const content = (r: typeof rep) =>
        Object.fromEntries(
          Object.entries(r.nodes).map(([fen, n]) => [
            fen,
            n.edges.map((e) => [e.uci, e.nags, e.comment, e.annotations]),
          ]),
        );
      expect(content(again)).toEqual(content(rep));
      // Both parsers agree on what the positions are.
      expect(new Set(flatten(parsed.rootNodes).map((n) => n.fen))).toEqual(
        new Set(Object.keys(rep.nodes).filter((f) => f !== rep.rootFen)),
      );
    }
  });
});
