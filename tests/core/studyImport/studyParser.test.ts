import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import { normalizeFen, STANDARD_START_FEN } from '../../../src/core/pgnCompiler';
import { parseStudyPgn, studyOrientation } from '../../../src/core/studyImport';
import { fixture, flatten, shape, study } from './helpers';

const moves = (pgn: string) => study(pgn).chapters[0]!;

describe('real Lichess studies', () => {
  const studies = {
    najdorf: parseStudyPgn(fixture('j43moXo6')),
    schlechter: parseStudyPgn(fixture('eiZ1Cmyl')),
    morra: parseStudyPgn(fixture('dfohWgXs')),
  };

  it('finds every chapter and skips nothing', () => {
    expect(studies.najdorf.chapters).toHaveLength(8);
    expect(studies.schlechter.chapters).toHaveLength(8);
    expect(studies.morra.chapters).toHaveLength(38);
    for (const s of Object.values(studies)) {
      expect(s.chapters.flatMap((c) => c.warnings)).toEqual([]);
      expect(s.chapters.map((c) => c.chapterIndex)).toEqual(s.chapters.map((_, i) => i));
    }
    expect(studies.najdorf.studyId).toBe('j43moXo6');
    expect(studies.najdorf.sourceUrl).toBe('https://lichess.org/study/j43moXo6');
  });

  // chess.js can't read these files itself (its grammar rejects comment + comment + variation), so it gets
  // the main line only, cut out with plain text replacement.
  const mainLineText = (pgn: string) => {
    let text = pgn.replace(/\{[^}]*\}/g, ' ');
    for (let before = ''; before !== text; ) {
      before = text;
      text = text.replace(/\([^()]*\)/g, ' ');
    }
    return text.replace(/\$\d+/g, ' ');
  };

  it('agrees with chess.js on every main line', () => {
    for (const s of Object.values(studies)) {
      for (const chapter of s.chapters) {
        const reference = new Chess();
        reference.loadPgn(mainLineText(chapter.rawPgn));
        const ours: string[] = [];
        for (let n = chapter.rootNodes[0]; n; n = n.children[0]) ours.push(n.san);
        expect(ours, chapter.title).toEqual(reference.history());
      }
    }
  });

  it('builds consistent nodes: legal moves, normalized keys, unique ids, linked parents', () => {
    const all = Object.values(studies).flatMap((s) => s.chapters);
    for (const chapter of all) {
      const nodes = flatten(chapter.rootNodes);
      expect(new Set(nodes.map((n) => n.id)).size).toBe(nodes.length);
      expect(nodes.length).toBe(chapter.totalPlies);
      for (const n of nodes) {
        const board = new Chess(`${n.parentFen} 0 1`);
        const move = board.move({ from: n.uci.slice(0, 2), to: n.uci.slice(2, 4), promotion: n.uci[4] });
        expect(move.san).toBe(n.san);
        expect(n.fen).toBe(normalizeFen(board.fen()));
        for (const child of n.children) {
          expect(child.parentFen).toBe(n.fen);
          expect(child.ply).toBe(n.ply + 1);
        }
      }
    }
  });

  it('leaves no raw tags in comments and keeps the drawings', () => {
    const nodes = studies.najdorf.chapters.flatMap((c) => flatten(c.rootNodes));
    expect(nodes.some((n) => /\[%/.test(n.comment ?? ''))).toBe(false);
    expect(nodes.reduce((sum, n) => sum + n.annotations.arrows.length, 0)).toBeGreaterThan(1400);
    expect(nodes.reduce((sum, n) => sum + n.annotations.squares.length, 0)).toBeGreaterThan(200);
  });

  it('flags exactly the chapters the preset notes say to prune', () => {
    const flagged = (s: typeof studies.morra) =>
      s.chapters.filter((c) => c.likelyIntroOnly || c.likelyModelGame).map((c) => c.chapterIndex + 1);
    expect(flagged(studies.morra)).toEqual([1, 2]);
    // Notes: 1, 6, 8. Chapter 7 is a pawn-structure diagram without any moves.
    expect(flagged(studies.najdorf)).toEqual([1, 6, 7, 8]);
    expect(studies.najdorf.chapters[7]).toMatchObject({ likelyModelGame: true, event: 'World Championship Candidates' });
    expect(flagged(studies.schlechter)).toEqual([1]);
  });

  it('reads orientation, ids, titles and custom starts', () => {
    expect(studies.najdorf.chapters.every((c) => c.orientation === 'black')).toBe(true);
    expect(studies.morra.chapters[2]).toMatchObject({
      title: 'Siberian Trap',
      chapterId: 'UpmHD6H3',
      orientation: 'black',
      isCustomStartFen: true,
      startingFen: 'r1b1kb1r/ppqp1ppp/2n1pn2/8/2B1P3/2N2N2/PP3PPP/R1BQ1RK1 w kq - 0 1',
    });
    expect(studies.morra.chapters.filter((c) => c.isCustomStartFen)).toHaveLength(34);
    // "8. b4" keeps its real move number.
    expect(studies.morra.chapters[27]!.rootNodes[0]).toMatchObject({ san: 'b4', ply: 15 });
  });
});

describe('splitting chapters', () => {
  it('is not fooled by header-like text, brackets, quotes and newlines in comments', () => {
    const s = study(
      '1. e4 { He wrote:\n[Event "Fake"]\n\n1. d4 is "best" (really?) ; no [%cal Ge2e4] } e5',
      '1. d4 { second 🔥♟ é } d5',
    );
    expect(s.chapters.map((c) => [c.title, shape(c.rootNodes)])).toEqual([
      ['Ch 1', 'e4 e5'],
      ['Ch 2', 'd4 d5'],
    ]);
    const [e4] = s.chapters[0]!.rootNodes;
    expect(e4!.comment).toBe('He wrote: [Event "Fake"] 1. d4 is "best" (really?) ; no');
    expect(e4!.annotations.arrows).toEqual([{ from: 'e2', to: 'e4', color: 'green' }]);
    expect(s.chapters[1]!.rootNodes[0]!.comment).toBe('second 🔥♟ é');
  });

  it('handles CRLF, a BOM, header-only chapters and chapters without blank lines between them', () => {
    const pgn =
      '\uFEFF[Event "A: one"]\r\n\r\n1. e4 *\r\n[Event "A: empty"]\r\n[Event "A: two"]\r\n[Result "*"]\r\n\r\n*\r\n[Event "A: three"]\r\n\r\n1. c4 1-0';
    const { chapters } = parseStudyPgn(pgn);
    expect(chapters.map((c) => c.title)).toEqual(['one', 'empty', 'two', 'three']);
    expect(chapters.map((c) => c.totalPlies)).toEqual([1, 0, 0, 1]);
    expect(chapters[0]!.rawPgn).toBe('[Event "A: one"]\r\n\r\n1. e4 *');
  });

  it('accepts escaped and unescaped quotes and brackets in header values', () => {
    const { chapters } = parseStudyPgn('[Event "S: x"]\n[ChapterName "The \\"Poisoned\\" [b2] "pawn""]\n\n1. e4 *');
    expect(chapters[0]!.title).toBe('The "Poisoned" [b2] "pawn"');
  });

  it('parses bare move text and copes with empty input', () => {
    expect(shape(parseStudyPgn('1. e4 e5').chapters[0]!.rootNodes)).toBe('e4 e5');
    expect(parseStudyPgn('1. e4').chapters[0]!.title).toBe('Chapter 1');
    expect(parseStudyPgn('').chapters).toEqual([]);
    expect(parseStudyPgn(' \n').chapters).toEqual([]);
  });

  it('takes the title from the event when there is no chapter name', () => {
    const withStudy = parseStudyPgn('[Event "My: Study: Line 1"]\n[StudyName "My: Study"]\n\n1. e4 *');
    expect(withStudy.chapters[0]!.title).toBe('Line 1');
  });
});

describe('comments', () => {
  it('keeps balanced nested braces together', () => {
    const c = moves('1. e4 { a { b } c } e5 { plain } 2. Nf3');
    expect(shape(c.rootNodes)).toBe('e4 e5 Nf3');
    expect(c.rootNodes[0]!.comment).toBe('a { b } c');
  });

  it('does not let a stray opening brace swallow moves', () => {
    const c = moves('1. e4 { see {f7 } e5 { ok } 2. Nf3 { fine }');
    expect(shape(c.rootNodes)).toBe('e4 e5 Nf3');
    expect(c.rootNodes[0]!.children[0]!.comment).toBe('ok');
  });

  it('reads an unterminated comment to the end', () => {
    expect(moves('1. e4 e5 { never closed').rootNodes[0]!.children[0]!.comment).toBe('never closed *');
  });

  it('supports ; comments and % lines', () => {
    const c = moves('1. e4 ; best { by test\n% 1. d4 ignored\ne5');
    expect(shape(c.rootNodes)).toBe('e4 e5');
    expect(c.rootNodes[0]!.comment).toBe('best { by test');
  });

  it('joins several comments, strips every tag and collects the drawings', () => {
    const c = moves(
      '1. e4 { First [%clk 1:02:03] } { [%csl Gd4,Rf7,Bx9][%cal Ge2e4,Rc7c5,Ba1h8,Yb1c3,Zz1z2] } { [%eval 0.3] second }',
    );
    const [e4] = c.rootNodes;
    expect(e4!.comment).toBe('First second');
    expect(e4!.annotations).toEqual({
      arrows: [
        { from: 'e2', to: 'e4', color: 'green' },
        { from: 'c7', to: 'c5', color: 'red' },
        { from: 'a1', to: 'h8', color: 'blue' },
        { from: 'b1', to: 'c3', color: 'yellow' },
      ],
      squares: [
        { square: 'd4', color: 'green' },
        { square: 'f7', color: 'red' },
      ],
    });
  });

  it('leaves out the comment when only tags were in it', () => {
    expect(moves('1. e4 { [%cal Ge2e4] }').rootNodes[0]).not.toHaveProperty('comment');
  });

  it('keeps text before the first move as the chapter intro', () => {
    const c = moves('{ Welcome! } { [%csl Gd5] } 1. e4');
    expect(c.introComment).toBe('Welcome!');
    expect(c.introAnnotations!.squares).toEqual([{ square: 'd5', color: 'green' }]);
    expect(c.rootNodes[0]).not.toHaveProperty('comment');
  });
});

describe('variations and move marks', () => {
  it('follows deeply nested variations', () => {
    const c = moves('1. e4 (1. d4 d5 (1... Nf6 2. c4 (2. Bg5 d5 (2... c5)) g6) 2. c4) (1. c4) e5 (1... c5) 2. Nf3');
    expect(shape(c.rootNodes)).toBe('e4 (d4 d5 (Nf6 c4 (Bg5 d5 (c5)) g6) c4) (c4) e5 (c5) Nf3');
    expect(c.branchCount).toBe(6);
    expect(flatten(c.rootNodes).filter((n) => n.isMainline).map((n) => n.san)).toEqual(['e4', 'e5', 'Nf3']);
  });

  it('survives thousands of nested variations', () => {
    const depth = 3000;
    const c = moves(`1. e4 ${'(1. d4 '.repeat(depth)}${')'.repeat(depth)} e5`);
    expect(shape(c.rootNodes)).toBe('e4 (d4) e5');
  });

  it('merges a variation that repeats the main move', () => {
    const c = moves('1. e4 { a } e5 (1... e5 { b } 2. Nc3) 2. Nf3');
    expect(shape(c.rootNodes)).toBe('e4 e5 Nc3 (Nf3)');
  });

  it('reads NAGs as numbers and symbols', () => {
    const c = moves('1. e4! $14 e5?! 2. Nf3 !! Nc6?? $2 $0 3. Bb5 !? a6 ?');
    expect(flatten(c.rootNodes).map((n) => n.nags)).toEqual([[1, 14], [6], [3], [4, 2], [5], [2]]);
  });

  it('accepts loose notation: zero castling, figurines, missing numbers, e.p., unknown symbols', () => {
    const c = moves('1.e4 e5 ♘f3 ♞c6 3.Bc4 ± Bc5 4.0-0 d5 5. exd5 ⩲ f5 6…');
    expect(c.warnings).toEqual([]);
    expect(shape(c.rootNodes)).toBe('e4 e5 Nf3 Nc6 Bc4 Bc5 O-O d5 exd5 f5');
    expect(shape(moves('1. e4 Nf6 2. e5 d5 3. exd6 e.p. Qxd6').rootNodes)).toBe('e4 Nf6 e5 d5 exd6 Qxd6');
  });

  it('a result inside a variation does not end the chapter', () => {
    expect(shape(moves('1. e4 e5 (1... f5 2. exf5 1-0) 2. Nf3').rootNodes)).toBe('e4 e5 (f5 exf5) Nf3');
  });
});

describe('bad input', () => {
  it('drops only the rest of the line after an illegal move', () => {
    const c = moves('1. e4 e5 2. Nf3 (2. Qxe5 Nc6 (2... d6) 3. d4) Nc6');
    expect(shape(c.rootNodes)).toBe('e4 e5 Nf3 Nc6');
    expect(c.warnings).toEqual(['Skipped from illegal move "Qxe5" (ply 3)']);
  });

  it('still reads the alternative to an illegal move', () => {
    const c = moves('1. e4 e5 2. Ke3 (2. Nf3 Nc6) d5 (2... d6)');
    expect(shape(c.rootNodes)).toBe('e4 e5 Nf3 Nc6');
  });

  it('stops at null moves instead of playing on with the wrong side', () => {
    const c = moves('1. e4 -- 2. d4 d5');
    expect(shape(c.rootNodes)).toBe('e4');
    expect(c.warnings).toHaveLength(1);
  });

  it('ignores unbalanced parentheses', () => {
    expect(shape(moves('1. e4 ) e5 (1... c5').rootNodes)).toBe('e4 e5 (c5)');
    expect(shape(moves('(1. d4) 1. e4').rootNodes)).toBe('e4');
  });

  it('reports bad start positions and other variants', () => {
    const s = study(
      { headers: '[FEN "8/8/8/8/8/8/8/8 w - - 0 1"]', moves: '1. e4' },
      { headers: '[FEN "nonsense"]', moves: '1. e4' },
      { headers: '[Variant "Atomic"]', moves: '1. e4' },
      { headers: '[Variant "From Position"]\n[FEN "4k3/4P3/8/8/8/8/8/4K3 w - - 0 1"]', moves: '1. Kd2' },
    );
    expect(s.chapters.map((c) => [c.totalPlies, c.isCustomStartFen, c.warnings.length])).toEqual([
      [0, true, 1],
      [0, true, 1],
      [0, false, 1],
      [1, true, 0],
    ]);
  });
});

describe('positions', () => {
  it('handles promotion, underpromotion and checks', () => {
    const fen = '[FEN "3r2k1/4P3/8/8/8/8/8/4K3 w - - 0 40"]';
    const c = study({ headers: fen, moves: '40. e8=Q+ (40. exd8=N) (40. exd8R+) (40. e8=B) Rxe8+' }).chapters[0]!;
    expect(c.warnings).toEqual([]);
    expect(c.rootNodes.map((n) => [n.san, n.uci])).toEqual([
      ['e8=Q+', 'e7e8q'],
      ['exd8=N', 'e7d8n'],
      ['exd8=R+', 'e7d8r'],
      ['e8=B', 'e7e8b'],
    ]);
    expect(c.rootNodes[0]!.ply).toBe(79);
  });

  it('keeps the en-passant square only when the capture is legal', () => {
    const last = (pgn: string) => flatten(moves(pgn).rootNodes).at(-1)!.fen.split(' ')[3];
    expect(last('1. e4')).toBe('-');
    expect(last('1. e4 a6 2. e5 d5')).toBe('d6');
    expect(last('1. e4 a6 2. e5 a5')).toBe('-');
  });

  it('reaches the same key through different move orders', () => {
    const a = flatten(moves('1. e4 e5 2. Nf3 Nc6').rootNodes).at(-1)!.fen;
    const b = flatten(moves('1. Nf3 Nc6 2. e4 e5').rootNodes).at(-1)!.fen;
    expect(a).toBe(b);
  });

  it('treats the standard position written out as a FEN as standard', () => {
    const c = study({ headers: `[FEN "${STANDARD_START_FEN}"]`, moves: '1. e4' }).chapters[0]!;
    expect(c.isCustomStartFen).toBe(false);
  });

  it('defaults to White when the orientation is missing or odd', () => {
    const s = study('1. e4', { headers: '[Orientation "Black"]', moves: '1. e4' }, { headers: '[Orientation "?"]', moves: '1. e4' });
    expect(s.chapters.map((c) => c.orientation)).toEqual(['white', 'black', 'white']);
  });
});

describe('chapter heuristics', () => {
  const long = new Chess();
  for (let i = 0; i < 15; i += 1) ['Nf3', 'Nf6', 'Ng1', 'Ng8'].forEach((m) => long.move(m));
  const linear = long.pgn().replace(/\[.*\]\s*/g, '').replace(/\*$/, '');

  it('recognizes model games by players, result or a long single line', () => {
    const s = study(
      { headers: '[White "Carlsen"]\n[Black "Nakamura"]', moves: '1. e4 e5 2. Nf3 Nc6' },
      { headers: '[White "?"]\n[Black "?"]', moves: '1. e4 e5 2. Nf3 Nc6' },
      { headers: '[Result "1-0"]', moves: '1. e4 e5 2. Nf3 Nc6' },
      linear,
      '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6',
    );
    expect(s.chapters.map((c) => c.likelyModelGame)).toEqual([true, false, true, true, false]);
  });

  it('recognizes intros by length or title, but not short custom positions', () => {
    const s = study(
      '1. e4 c5',
      '1. e4 c5 2. d4 cxd4',
      { headers: '[ChapterName "Introduction"]', moves: '1. e4 c5 2. d4 cxd4 3. c3' },
      { headers: '[FEN "6k1/5ppp/8/8/8/8/8/R3K3 w Q - 0 1"]', moves: '1. Ra8+ Kh7' },
      { headers: '[FEN "6k1/5ppp/8/8/8/8/8/R3K2R w KQ - 0 1"]', moves: '1. O-O g6 2. Ra8+ Kg7' },
    );
    expect(s.chapters.map((c) => c.likelyIntroOnly)).toEqual([true, false, true, true, false]);
  });
});

describe('analysis with player names (E2E_BUGS.md P1-9)', () => {
  const moves = '1. e4 e5 (1... c5 2. Nf3 (2. c3 d5 (2... Nf6 3. e5 Nd5)) 2... d6 3. d4) (1... e6 2. d4 d5) 2. Nf3 Nc6 3. Bb5';
  const players = '[White "Tester"]\n[Black "Opponent"]';

  it('is theory if it branches and has no result, and a game otherwise', () => {
    const s = study(
      { headers: `${players}\n[Result "*"]`, moves },
      { headers: `${players}\n[Result "1-0"]`, moves },
      { headers: `${players}\n[Result "*"]`, moves: '1. e4 e5 2. Nf3 Nc6' },
    );
    expect(s.chapters.map((c) => c.likelyModelGame)).toEqual([false, true, true]);
  });
});

describe('the side a study is written for (P1-4)', () => {
  it('follows most chapters, and stays open if the PGN says nothing', () => {
    expect(studyOrientation(parseStudyPgn(fixture('j43moXo6')))).toBe('black');
    expect(studyOrientation(parseStudyPgn(fixture('eiZ1Cmyl')))).toBe('white');
    expect(studyOrientation(parseStudyPgn('1. e4 e5'))).toBeNull();
    const black = { headers: '[Orientation "Black"]', moves: '1. e4 c5' };
    expect(studyOrientation(study(black, black, { headers: '[Orientation "white"]', moves: '1. d4' }))).toBe('black');
  });
});
