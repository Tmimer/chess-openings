/**
 * Lichess study PGN -> {@link ParsedStudy}.
 *
 * Built for text people typed by hand: comments may hold brackets, quotes, newlines, emojis or unbalanced
 * braces, and one bad move must not cost the rest of the study. Nothing here throws on bad input; problems
 * are reported per chapter in `warnings`.
 *
 * Conventions:
 * - `chapterIndex` is 0-based.
 * - `ply` is counted from the game start using the move counters of the chapter's FEN (`8. b4` is ply 15).
 * - `totalPlies` counts every move in the chapter, variations included; `maxDepthPly` is the largest `ply`.
 * - `branchCount` is the number of alternatives: moves that are not the first choice in their position.
 */
import { Chess } from 'chess.js';
import type { Side, BoardAnnotation, ParsedMoveNode, ParsedStudy, ParsedStudyChapter } from '../../types/contracts';
import { normalizeFen, parseComment, STANDARD_START_FEN, withValidCounters } from '../pgnCompiler';
import type { NormalizedFen } from '../types';
import { emptyAnnotations, mergeAnnotations, toContractAnnotations } from './annotations';
import { extractStudyId, studyUrl } from './studyId';

/** A {@link ParsedStudyChapter} plus what the contract type has no field for. */
export interface ParsedChapter extends ParsedStudyChapter {
  /** Text before the first move. */
  introComment?: string;
  /** Arrows and squares drawn on the starting position. */
  introAnnotations?: BoardAnnotation;
  /** Problems that made the parser skip something (illegal move, bad FEN, variant, ...). */
  warnings: string[];
}

export interface ParsedStudyResult extends ParsedStudy {
  chapters: ParsedChapter[];
}

export interface ParseStudyOptions {
  /** Study id or URL. Default: taken from the `[ChapterURL]` headers. */
  studyId?: string;
  /** ISO timestamp. Default: now. */
  fetchedAt?: string;
}

/* -------------------------------------------------------------------------- */
/* Tokenizer                                                                  */
/* -------------------------------------------------------------------------- */

type Token =
  | { t: 'tag'; at: number; name: string; value: string }
  | { t: 'comment'; text: string }
  | { t: 'move'; san: string }
  | { t: 'nag'; nag: number }
  | { t: 'open' }
  | { t: 'close' }
  | { t: 'result' };

const SUFFIX_NAGS: Record<string, number> = { '!': 1, '?': 2, '!!': 3, '??': 4, '!?': 5, '?!': 6 };
const FIGURINES: Record<string, string> = {
  '♔': 'K', '♕': 'Q', '♖': 'R', '♗': 'B', '♘': 'N', '♙': '',
  '♚': 'K', '♛': 'Q', '♜': 'R', '♝': 'B', '♞': 'N', '♟': '',
};

// The value runs to the last `"]` of the line, so unescaped quotes and brackets inside it are fine.
const TAG = /\[[ \t]*([A-Za-z0-9_]+)[ \t]+"(.*)"[ \t]*\][ \t]*(?=\r?\n|$)/y;
/** A well-formed tag with something else behind it on the line: another tag, the move text or a comment. */
const INLINE_TAG =
  /\[[ \t]*([A-Za-z0-9_]+)[ \t]+"((?:[^"\\\r\n]|\\.)*)"[ \t]*\][ \t]*(?=\[[ \t]*[A-Za-z0-9_]+[ \t]+"|\d+[ \t]*\.|[{*])/y;
/** A "pass" move. Positions after it would have the wrong side to move, so it ends the line. */
const NULL_MOVE = '--';

/** Tried in order at each position of the move text. */
const MOVE_TEXT_RULES: Array<[RegExp, (m: RegExpExecArray) => Token | null]> = [
  [/\$(\d+)/y, (m) => ({ t: 'nag', nag: Number(m[1]) })],
  [/(?:1-0|0-1|1\/2-1\/2|½-½|\*)(?![\w/-])/y, () => ({ t: 'result' })],
  [/[O0]-[O0](?:-[O0])?[+#]?/y, (m) => ({ t: 'move', san: m[0].replace(/0/g, 'O') })],
  [/--|Z0/y, () => ({ t: 'move', san: NULL_MOVE })],
  [/[!?]+/y, (m) => (SUFFIX_NAGS[m[0]] ? { t: 'nag', nag: SUFFIX_NAGS[m[0]]! } : null)],
  [/\d+[ \t]*(?:\.+|…)|\.+|…/y, () => null], // move numbers: "1." "12..." "12…"
  [/e\.p\.?/y, () => null],
  [
    /[A-Za-z♔-♟][A-Za-z0-9♔-♟=+#:-]*/y,
    (m) => ({ t: 'move', san: m[0].replace(/[♔-♟]/g, (f) => FIGURINES[f] ?? '') }),
  ],
];

function isLineStart(src: string, i: number): boolean {
  for (let k = i - 1; k >= 0; k -= 1) {
    const c = src[k];
    if (c === '\n' || c === '\r') return true;
    if (c !== ' ' && c !== '\t') return false;
  }
  return true;
}

/**
 * Index of the `}` that ends the comment opened at `open`.
 *
 * PGN comments don't nest, so that is the first `}`. If the text so far has extra `{`, the comment is
 * extended only while the next brace is another `}`: `{ a { b } c }` is one comment, but in
 * `{ see {f7 } 2. Nf3 { ok }` the stray brace doesn't swallow the moves.
 */
function commentEnd(src: string, open: number): number {
  let end = src.indexOf('}', open + 1);
  if (end < 0) return -1;
  let extra = src.slice(open + 1, end).split('{').length - 1;
  while (extra > 0) {
    const next = src.slice(end + 1).search(/[{}]/);
    if (next < 0 || src[end + 1 + next] !== '}') break;
    end += next + 1;
    extra -= 1;
  }
  return end;
}

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const match = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = i;
    const m = re.exec(src);
    if (m) i += m[0].length;
    return m;
  };

  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i += 1;
    } else if (c === '{') {
      const end = commentEnd(src, i);
      tokens.push({ t: 'comment', text: src.slice(i + 1, end < 0 ? undefined : end) });
      i = end < 0 ? src.length : end + 1;
    } else if (c === ';' || (c === '%' && isLineStart(src, i))) {
      const eol = src.indexOf('\n', i);
      const end = eol < 0 ? src.length : eol;
      if (c === ';') tokens.push({ t: 'comment', text: src.slice(i + 1, end) });
      i = end;
    } else if (c === '[' && (isLineStart(src, i) || tokens.at(-1)?.t === 'tag')) {
      const at = i;
      const m = match(INLINE_TAG) ?? match(TAG);
      if (m) tokens.push({ t: 'tag', at, name: m[1]!.toLowerCase(), value: m[2]!.replace(/\\(["\\])/g, '$1') });
      else i += 1;
    } else if (c === '(' || c === ')') {
      tokens.push({ t: c === '(' ? 'open' : 'close' });
      i += 1;
    } else {
      i += pushMoveText(src, i, tokens);
    }
  }
  return tokens;
}

/** Read one piece of move text at `i` into `tokens`; returns how many characters it used. */
function pushMoveText(src: string, i: number, tokens: Token[]): number {
  for (const [re, build] of MOVE_TEXT_RULES) {
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) continue;
    const token = build(m);
    if (token) tokens.push(token);
    return m[0].length;
  }
  return 1; // unknown symbol (±, ⩲, stray `}` or `]`, ...)
}

/* -------------------------------------------------------------------------- */
/* Chapters                                                                   */
/* -------------------------------------------------------------------------- */

interface RawChapter {
  tags: Record<string, string>;
  moves: Token[];
  start: number;
  end: number;
}

/** A header block starts a chapter. Text before the first header is a chapter without headers. */
function splitChapters(tokens: Token[], length: number): RawChapter[] {
  const chapters: RawChapter[] = [];
  let inHeader = false;
  let ended = false; // saw the result; anything up to the next header is a trailing remark
  let depth = 0;
  for (const token of tokens) {
    let cur = chapters.at(-1);
    if (token.t === 'tag') {
      if (!cur || !inHeader || (token.name === 'event' && 'event' in cur.tags)) {
        if (cur) cur.end = token.at;
        cur = { tags: {}, moves: [], start: token.at, end: length };
        chapters.push(cur);
        inHeader = true;
        ended = false;
        depth = 0;
      }
      cur.tags[token.name] = token.value;
      continue;
    }
    inHeader = false;
    if (ended) continue;
    if (token.t === 'open') depth += 1;
    if (token.t === 'close') depth -= 1;
    if (token.t === 'result') {
      ended = depth <= 0 && cur !== undefined;
      continue;
    }
    if (!cur) {
      cur = { tags: {}, moves: [], start: 0, end: length };
      chapters.push(cur);
    }
    cur.moves.push(token);
  }
  return chapters;
}

interface Line {
  siblings: ParsedMoveNode[];
  /** Full FEN of the position to move in; `null` once the line can't be followed any more. */
  fen: string | null;
  ply: number;
  /** Where a variation starting now branches off: the position before the last move. */
  branch: { fen: string; siblings: ParsedMoveNode[]; ply: number } | null;
  last: ParsedMoveNode | null;
  mainline: boolean;
  /** Comments of a variation that come before its first move: they belong to that move. */
  leading?: string[];
}

function moveTokensToTree(
  tokens: Token[],
  startFen: string,
  chapterIndex: number,
  chapter: Pick<ParsedChapter, 'warnings' | 'introComment' | 'introAnnotations'>,
): ParsedMoveNode[] {
  const roots: ParsedMoveNode[] = [];
  const startFields = startFen.split(' ');
  const startPly = (Math.max(1, Number(startFields[5]) || 1) - 1) * 2 + (startFields[1] === 'b' ? 1 : 0);
  let count = 0;

  let line: Line = { siblings: roots, fen: startFen, ply: startPly, branch: null, last: null, mainline: true };
  // Explicit stack: nesting depth comes from the input.
  const stack: Line[] = [];

  for (const token of tokens) {
    switch (token.t) {
      case 'open':
        stack.push(line);
        line = line.branch
          ? { ...line.branch, branch: null, last: null, mainline: false }
          : { siblings: [], fen: null, ply: 0, branch: null, last: null, mainline: false };
        break;
      case 'close':
        line = stack.pop() ?? line;
        break;
      case 'nag':
        if (line.last && token.nag > 0 && !line.last.nags.includes(token.nag)) line.last.nags.push(token.nag);
        break;
      case 'comment': {
        if (line.last) {
          annotate(line.last, token.text);
        } else if (stack.length > 0) {
          line.leading = [...(line.leading ?? []), token.text];
        } else if (line.mainline && roots.length === 0) {
          const { text, annotations } = parseComment(token.text);
          const marks = toContractAnnotations(annotations);
          if (text) chapter.introComment = chapter.introComment ? `${chapter.introComment} ${text}` : text;
          chapter.introAnnotations = mergeAnnotations(chapter.introAnnotations ?? emptyAnnotations(), marks);
        }
        break;
      }
      case 'move': {
        if (line.fen === null) {
          line.branch = null;
          line.last = null;
          break;
        }
        const before = line.fen;
        let move;
        try {
          if (token.san === NULL_MOVE) throw new Error('null move');
          move = new Chess(before).move(token.san);
        } catch {
          chapter.warnings.push(`Skipped from illegal move "${token.san}" (ply ${line.ply + 1})`);
          // A variation right after the bad move is an alternative to it and still has a valid start.
          line = { ...line, fen: null, last: null, branch: { fen: before, siblings: line.siblings, ply: line.ply } };
          break;
        }
        const uci = `${move.from}${move.to}${move.promotion ?? ''}`;
        let node = line.siblings.find((n) => n.uci === uci);
        if (!node) {
          node = {
            id: `c${chapterIndex}-m${count}`,
            fen: normalizeFen(move.after),
            parentFen: normalizeFen(before),
            san: move.san,
            uci,
            ply: line.ply + 1,
            nags: [],
            annotations: emptyAnnotations(),
            isMainline: line.mainline,
            children: [],
          };
          count += 1;
          line.siblings.push(node);
        }
        for (const raw of line.leading ?? []) annotate(node, raw);
        line = {
          siblings: node.children,
          fen: move.after,
          ply: line.ply + 1,
          branch: { fen: before, siblings: line.siblings, ply: line.ply },
          last: node,
          mainline: line.mainline,
        };
        break;
      }
      default:
        break;
    }
  }
  return roots;
}

/** Add a raw comment, with its drawings, to a move. */
function annotate(node: ParsedMoveNode, raw: string): void {
  const { text, annotations } = parseComment(raw);
  node.annotations = mergeAnnotations(node.annotations, toContractAnnotations(annotations));
  if (!text || node.comment?.includes(text)) return;
  node.comment = node.comment ? `${node.comment} ${text}` : text;
}


/* -------------------------------------------------------------------------- */
/* Headers and heuristics                                                     */
/* -------------------------------------------------------------------------- */

const STANDARD_KEY = normalizeFen(STANDARD_START_FEN);
const PLAYABLE_VARIANTS = new Set(['', '?', 'standard', 'chess', 'from position']);
const MODEL_GAME_MIN_PLIES = 28;
const MODEL_GAME_MAX_BRANCHES = 2;
const INTRO_TITLE = /\b(?:intro|introduction|table of contents|contents|foreword|preface|welcome|credits|about this study)\b/i;
const INTRO_TITLE_MAX_PLIES = 80;

const known = (value: string | undefined): value is string => !!value && !/^[?\s.-]*$/.test(value);

/** Longest `"...: "` prefix shared by every event, e.g. the study name when `[StudyName]` is missing. */
function sharedEventPrefix(events: string[]): string {
  if (events.length < 2) return '';
  let prefix = events[0]!;
  for (const event of events) while (!event.startsWith(prefix)) prefix = prefix.slice(0, -1);
  return prefix.slice(0, prefix.lastIndexOf(': ') + 2 || 0);
}

function chapterTitle(tags: Record<string, string>, sharedPrefix: string, index: number): string {
  if (known(tags['chaptername'])) return tags['chaptername'].trim();
  const event = tags['event']?.trim();
  if (!known(event)) return `Chapter ${index + 1}`;
  const prefix = known(tags['studyname']) ? `${tags['studyname']}: ` : sharedPrefix;
  return (prefix && event.startsWith(prefix) && event.slice(prefix.length).trim()) || event;
}

function chapterIdFrom(tags: Record<string, string>): string | undefined {
  const url = [tags['chapterurl'], tags['site']].find((u) => u?.includes('/study/'));
  return /\/study\/[A-Za-z0-9]{8}\/([A-Za-z0-9]{8})\b/.exec(url ?? '')?.[1];
}

/** Size of a move tree (see the conventions at the top). mainlinePlies follows the first choice only. */
export function measureMoveTree(roots: ParsedMoveNode[]) {
  let totalPlies = 0;
  let maxDepthPly = 0;
  let branchCount = 0;
  const stack = [roots];
  while (stack.length > 0) {
    const siblings = stack.pop()!;
    branchCount += Math.max(0, siblings.length - 1);
    for (const node of siblings) {
      totalPlies += 1;
      maxDepthPly = Math.max(maxDepthPly, node.ply);
      if (node.children.length > 0) stack.push(node.children);
    }
  }
  let mainlinePlies = 0;
  for (let node = roots[0]; node; node = node.children[0]) mainlinePlies += 1;
  return { totalPlies, maxDepthPly, branchCount, mainlinePlies };
}

function parseChapter(raw: RawChapter, index: number, src: string, sharedPrefix: string): ParsedChapter {
  const { tags } = raw;
  const warnings: string[] = [];
  const extra: Pick<ParsedChapter, 'warnings' | 'introComment' | 'introAnnotations'> = { warnings };

  let startingFen = STANDARD_START_FEN;
  let startKey: NormalizedFen | null = STANDARD_KEY;
  const fenTag = tags['fen']?.trim();
  if (fenTag) {
    startingFen = fenTag;
    try {
      startKey = normalizeFen(fenTag);
      startingFen = withValidCounters(fenTag);
    } catch {
      startKey = null;
      warnings.push(`Invalid starting position "${fenTag}"`);
    }
  }
  const variant = (tags['variant'] ?? '').trim().toLowerCase();
  const playable = PLAYABLE_VARIANTS.has(variant);
  if (!playable) warnings.push(`Unsupported variant "${tags['variant']}"`);

  const rootNodes = startKey && playable ? moveTokensToTree(raw.moves, startingFen, index, extra) : [];
  const stats = measureMoveTree(rootNodes);
  const title = chapterTitle(tags, sharedPrefix, index);
  const isCustomStartFen = startKey !== STANDARD_KEY;
  const orientation: Side = /^\s*black\s*$/i.test(tags['orientation'] ?? '') ? 'black' : 'white';
  const hasPlayers = known(tags['white']) && known(tags['black']);
  const decided = /^(?:1-0|0-1|1\/2-1\/2)$/.test((tags['result'] ?? '').trim());
  const linear = stats.branchCount <= MODEL_GAME_MAX_BRANCHES;
  const longAndLinear = stats.mainlinePlies > MODEL_GAME_MIN_PLIES && linear;
  // Many tools fill in player names for analysis too. Without a result, branching theory is not a game.
  const playedGame = decided || (hasPlayers && linear);
  // "Fewer than 2 moves": from a custom position even 2 plies can be a trap worth keeping.
  const tooShort = stats.mainlinePlies < (isCustomStartFen ? 2 : 4);

  const chapter: ParsedChapter = {
    chapterIndex: index,
    title,
    orientation,
    startingFen,
    isCustomStartFen,
    totalPlies: stats.totalPlies,
    maxDepthPly: stats.maxDepthPly,
    branchCount: stats.branchCount,
    likelyModelGame: rootNodes.length > 0 && (playedGame || longAndLinear),
    likelyIntroOnly: tooShort || (INTRO_TITLE.test(title) && stats.totalPlies <= INTRO_TITLE_MAX_PLIES),
    rootNodes,
    rawPgn: src.slice(raw.start, raw.end).trim(),
    ...extra,
  };
  const chapterId = chapterIdFrom(tags);
  if (chapterId) chapter.chapterId = chapterId;
  if (known(tags['event'])) chapter.event = tags['event'];
  return chapter;
}

/** Parse a multi-chapter study export. Never throws on malformed PGN. */
export function parseStudyPgn(pgn: string, options: ParseStudyOptions = {}): ParsedStudyResult {
  const src = pgn.replace(/^\uFEFF/, '');
  const raws = splitChapters(tokenize(src), src.length);
  const prefix = sharedEventPrefix(raws.map((r) => r.tags['event'] ?? ''));
  const chapters = raws.map((raw, i) => parseChapter(raw, i, src, prefix));

  const fromHeaders = raws.map((r) => extractStudyId(r.tags['chapterurl'] ?? r.tags['site'] ?? '')).find(Boolean);
  const studyId = (options.studyId && (extractStudyId(options.studyId) ?? options.studyId)) || fromHeaders || '';
  return {
    studyId,
    sourceUrl: extractStudyId(studyId) ? studyUrl(studyId) : '',
    fetchedAt: options.fetchedAt ?? new Date().toISOString(),
    chapters,
  };
}
