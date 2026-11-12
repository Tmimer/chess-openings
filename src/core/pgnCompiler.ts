/**
 * PGN <-> Repertoire compiler.
 *
 * - `normalizeFen`            4-field FEN with legality-checked en-passant (invariant #1).
 * - `compilePgnToRepertoire`  PGN (variations, NAGs, comments, [%cal]/[%csl]) -> transposition-merged DAG.
 * - `exportRepertoireToPgn`   DAG -> PGN (main line + variations, each node expanded once).
 *
 * Contract types live in `./types`; do not redefine them here.
 */
import { Chess } from 'chess.js';
import type { Move } from 'chess.js';
import { createEmptyCard } from 'ts-fsrs';
import { fromFsrsCard } from './types';
import type {
  ArrowBrush,
  BoardAnnotation,
  Color,
  NormalizedFen,
  Repertoire,
  RepertoireEdge,
  RepertoireNode,
} from './types';

/* -------------------------------------------------------------------------- */
/* FEN normalization                                                          */
/* -------------------------------------------------------------------------- */

export const STANDARD_START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

/**
 * Normalize a FEN to its 4-field form (placement, active color, castling, en-passant),
 * so transpositions merge into one node (GEMINI.md invariant #1).
 *
 * The en-passant field is kept ONLY if the side to move has a legal en-passant capture
 * to that square; otherwise it becomes `-`. Pseudo en-passant squares (set after every
 * double pawn push by many tools) therefore never prevent transposition merging.
 *
 * @throws Error if the FEN has fewer than 4 fields or is not a valid position.
 */
export function normalizeFen(fen: string): NormalizedFen {
  const fields = fen.trim().split(/\s+/);
  if (fields.length < 4) {
    throw new Error(`Invalid FEN (expected at least 4 fields): "${fen}"`);
  }
  const [placement, active, castling, ep] = fields as [string, string, string, string];

  let enPassant = '-';
  if (ep !== '-') {
    let chess: Chess | null;
    try {
      chess = new Chess(`${placement} ${active} ${castling} ${ep} 0 1`);
    } catch {
      // Inconsistent en-passant square (wrong rank/side, no pawn behind it, ...): treat as
      // absent. The rest of the position is still validated below.
      chess = null;
    }
    if (chess) {
      const legal = chess.moves({ verbose: true }).some((m) => m.flags.includes('e') && m.to === ep);
      if (legal) enPassant = ep;
    }
  }

  const normalized = `${placement} ${active} ${castling} ${enPassant}`;
  new Chess(`${normalized} 0 1`); // throws on an invalid position
  return normalized as NormalizedFen;
}

/* -------------------------------------------------------------------------- */
/* PGN tokenizer                                                              */
/* -------------------------------------------------------------------------- */

export class PgnParseError extends Error {
  readonly position?: number;
  constructor(message: string, position?: number) {
    super(position === undefined ? message : `${message} (at ${position})`);
    this.name = 'PgnParseError';
    this.position = position;
  }
}

type Token =
  | { t: 'tag'; name: string; value: string }
  | { t: 'move'; san: string; nags: number[] }
  | { t: 'nag'; n: number }
  | { t: 'comment'; text: string }
  | { t: 'open' }
  | { t: 'close' }
  | { t: 'result' };

/** `!` `?` `!!` `??` `!?` `?!` -> NAG numbers $1..$6. */
const SUFFIX_NAGS: Record<string, number> = { '!': 1, '?': 2, '!!': 3, '??': 4, '!?': 5, '?!': 6 };
const NAG_SUFFIX: Record<number, string> = { 1: '!', 2: '?', 3: '!!', 4: '??', 5: '!?', 6: '?!' };

type Rule = [RegExp, (m: RegExpExecArray) => Token | null];

const RULES: Rule[] = [
  [/\s+/y, () => null],
  [/\{([^}]*)\}/y, (m) => ({ t: 'comment', text: m[1] ?? '' })],
  [/;([^\n]*)/y, (m) => ({ t: 'comment', text: m[1] ?? '' })],
  [/%[^\n]*/y, () => null], // PGN escape-mechanism lines
  [
    /\[\s*(\w+)\s+"((?:[^"\\]|\\.)*)"\s*\]/y,
    (m) => ({ t: 'tag', name: m[1]!, value: (m[2] ?? '').replace(/\\(.)/g, '$1') }),
  ],
  [/\(/y, () => ({ t: 'open' })],
  [/\)/y, () => ({ t: 'close' })],
  [/\$(\d+)/y, (m) => ({ t: 'nag', n: Number(m[1]) })],
  [/(?:1-0|0-1|1\/2-1\/2|\*)(?![\w/-])/y, () => ({ t: 'result' })],
  [/\d+\s*\.+/y, () => null], // move numbers: "1." "12..."
  [/[!?]{1,2}/y, (m) => ({ t: 'nag', n: SUFFIX_NAGS[m[0]] ?? 0 })],
  [
    /([A-Za-z0-9][A-Za-z0-9=+#:-]*)([!?]{0,2})/y,
    (m) => {
      const raw = m[1]!;
      const san = /^[O0](-[O0]){1,2}/.test(raw) ? raw.replace(/0/g, 'O') : raw; // 0-0 -> O-O
      return { t: 'move', san, nags: m[2] ? [SUFFIX_NAGS[m[2]]!] : [] };
    },
  ],
];

function tokenize(pgn: string): Token[] {
  const tokens: Token[] = [];
  const src = pgn.replace(/^\uFEFF/, '');
  let i = 0;
  outer: while (i < src.length) {
    for (const [re, build] of RULES) {
      re.lastIndex = i;
      const m = re.exec(src);
      if (m && m[0].length > 0) {
        const tok = build(m);
        if (tok) tokens.push(tok);
        i += m[0].length;
        continue outer;
      }
    }
    throw new PgnParseError(`Unexpected character "${src[i]}"`, i);
  }
  return tokens;
}

/* -------------------------------------------------------------------------- */
/* Comment / visual tag parsing                                               */
/* -------------------------------------------------------------------------- */

const BRUSH_BY_LETTER: Record<string, ArrowBrush> = {
  G: 'green',
  R: 'red',
  B: 'blue',
  Y: 'yellow',
};
const LETTER_BY_BRUSH: Record<string, string> = { green: 'G', red: 'R', blue: 'B', yellow: 'Y' };

export interface ParsedComment {
  /** Display text with `[%...]` commands stripped and whitespace collapsed. */
  text: string;
  annotations: BoardAnnotation;
}

/** Extract `[%cal ...]` arrows and `[%csl ...]` circles; strip every `[%cmd ...]` tag. */
export function parseComment(raw: string): ParsedComment {
  const annotations: BoardAnnotation = { arrows: [], circles: [] };

  for (const m of raw.matchAll(/\[%cal\s+([^\]]*)\]/g)) {
    for (const item of (m[1] ?? '').split(/[\s,]+/).filter(Boolean)) {
      const mm = /^([GRBY])([a-h][1-8])([a-h][1-8])$/.exec(item);
      if (mm) annotations.arrows.push({ orig: mm[2]!, dest: mm[3]!, brush: BRUSH_BY_LETTER[mm[1]!]! });
    }
  }
  for (const m of raw.matchAll(/\[%csl\s+([^\]]*)\]/g)) {
    for (const item of (m[1] ?? '').split(/[\s,]+/).filter(Boolean)) {
      const mm = /^([GRBY])([a-h][1-8])$/.exec(item);
      if (mm) annotations.circles.push({ square: mm[2]!, brush: BRUSH_BY_LETTER[mm[1]!]! });
    }
  }

  const text = raw
    .replace(/\[%[A-Za-z_]+\b[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { text, annotations: dedupeAnnotations(annotations) };
}

function dedupeAnnotations(a: BoardAnnotation): BoardAnnotation {
  const arrows = new Map(a.arrows.map((x) => [`${x.orig}${x.dest}:${x.brush}`, x]));
  const circles = new Map(a.circles.map((x) => [`${x.square}:${x.brush}`, x]));
  return { arrows: [...arrows.values()], circles: [...circles.values()] };
}

function unionAnnotations(a: BoardAnnotation, b: BoardAnnotation): BoardAnnotation {
  return dedupeAnnotations({
    arrows: [...a.arrows, ...b.arrows],
    circles: [...a.circles, ...b.circles],
  });
}

function mergeComment(existing: string | undefined, incoming: string): string | undefined {
  if (!incoming) return existing;
  if (!existing) return incoming;
  if (existing === incoming || existing.includes(incoming)) return existing;
  return `${existing} | ${incoming}`;
}

/* -------------------------------------------------------------------------- */
/* PGN -> Repertoire                                                          */
/* -------------------------------------------------------------------------- */

export interface CompileOptions {
  /** Repertoire id. Defaults to a random UUID. */
  id?: string;
  /** Clock used for `updatedAt` and initial FSRS cards. Defaults to `new Date()`. */
  now?: Date;
}

/**
 * Compile PGN text into a transposition-merged repertoire DAG.
 *
 * - Nested `(...)` variations are alternatives to the move they follow.
 * - Several games in one string are merged into the same repertoire.
 * - Positions reached by different move orders share one node (keyed by `normalizeFen`);
 *   outgoing edges are deduplicated by `uci` (`nags` and annotations unioned).
 * - Every trainable node (`turn === color && edges.length > 0`) gets a fresh FSRS card.
 *
 * @throws PgnParseError on malformed PGN or an illegal move.
 */
export function compilePgnToRepertoire(
  pgn: string,
  name: string,
  color: Color,
  opts: CompileOptions = {},
): Repertoire {
  const now = opts.now ?? new Date();
  const id = opts.id ?? globalThis.crypto.randomUUID();
  const tokens = tokenize(pgn);

  const nodes: Record<string, RepertoireNode> = {};
  let rootFen: NormalizedFen | null = null;

  const ensureNode = (fen: NormalizedFen): RepertoireNode => {
    let node = nodes[fen];
    if (!node) {
      node = { fen, turn: fen.split(' ')[1] === 'b' ? 'b' : 'w', edges: [] };
      nodes[fen] = node;
    }
    return node;
  };

  /** Play `san` from `fenBefore`; create or merge the edge. */
  const addMove = (
    fenBefore: string,
    san: string,
    nags: number[],
    at: number,
  ): { fenAfter: string; edge: RepertoireEdge } => {
    const chess = new Chess(fenBefore);
    let move: Move;
    try {
      move = chess.move(san);
    } catch {
      throw new PgnParseError(`Illegal or unparsable move "${san}" in position ${fenBefore}`, at);
    }
    const uci = `${move.from}${move.to}${move.promotion ?? ''}`;
    const fenAfter = chess.fen();
    const from = ensureNode(normalizeFen(fenBefore));
    const toKey = normalizeFen(fenAfter);
    ensureNode(toKey);

    let edge = from.edges.find((e) => e.uci === uci);
    if (!edge) {
      edge = {
        uci,
        san: move.san,
        nextFen: toKey,
        nags: [],
        annotations: { arrows: [], circles: [] },
      };
      from.edges.push(edge);
    }
    addNags(edge, nags);
    return { fenAfter, edge };
  };

  let pos = 0; // token cursor

  /** Parse a (sub)line starting at `startFen`; returns at `)` (variation) or end of game. */
  const parseLine = (startFen: string, depth: number): void => {
    let cur = startFen;
    let prev: string | null = null;
    let last: RepertoireEdge | null = null;

    while (pos < tokens.length) {
      const tok = tokens[pos]!;
      switch (tok.t) {
        case 'tag':
        case 'result':
          if (depth > 0) throw new PgnParseError('Unterminated variation (missing ")")', pos);
          return; // end of this game
        case 'close':
          if (depth === 0) throw new PgnParseError('Unmatched ")"', pos);
          pos++;
          return;
        case 'open':
          if (!prev || !last) throw new PgnParseError('Variation without a preceding move', pos);
          pos++;
          parseLine(prev, depth + 1); // alternative to the last move: starts BEFORE it
          break;
        case 'move': {
          pos++;
          prev = cur;
          const r = addMove(cur, tok.san, tok.nags, pos);
          cur = r.fenAfter;
          last = r.edge;
          break;
        }
        case 'nag':
          pos++;
          if (last && tok.n > 0) addNags(last, [tok.n]);
          break;
        case 'comment': {
          pos++;
          if (last) {
            const parsed = parseComment(tok.text);
            const merged = mergeComment(last.comment, parsed.text);
            if (merged !== undefined) last.comment = merged;
            last.annotations = unionAnnotations(last.annotations, parsed.annotations);
          }
          break;
        }
      }
    }
    if (depth > 0) throw new PgnParseError('Unterminated variation (missing ")")');
  };

  // Games: [tags] movetext [result]
  let sawGame = false;
  while (pos < tokens.length) {
    const tags: Record<string, string> = {};
    while (pos < tokens.length && tokens[pos]!.t === 'tag') {
      const tg = tokens[pos++] as Extract<Token, { t: 'tag' }>;
      tags[tg.name.toLowerCase()] = tg.value;
    }
    let startFen = STANDARD_START_FEN;
    if (tags['fen']) {
      try {
        startFen = new Chess(tags['fen']).fen();
      } catch {
        throw new PgnParseError(`Invalid [FEN] tag: "${tags['fen']}"`);
      }
    }
    const startKey = normalizeFen(startFen);
    ensureNode(startKey);
    rootFen ??= startKey;
    sawGame = true;

    parseLine(startFen, 0);
    if (pos < tokens.length && tokens[pos]!.t === 'result') pos++;
  }
  if (!sawGame || rootFen === null) throw new PgnParseError('Empty PGN');

  // Initialize FSRS cards on trainable nodes.
  for (const node of Object.values(nodes)) {
    if (node.turn === color && node.edges.length > 0) {
      node.card = fromFsrsCard(createEmptyCard(now), { nodeFen: node.fen, repertoireId: id });
    }
  }

  return {
    id,
    name,
    color,
    rootFen,
    nodes: nodes as Record<NormalizedFen, RepertoireNode>,
    updatedAt: now.getTime(),
  };
}

function addNags(edge: RepertoireEdge, nags: number[]): void {
  for (const n of nags) if (!edge.nags.includes(n)) edge.nags.push(n);
  edge.nags.sort((a, b) => a - b);
}

/** Back-compat wrapper for the Phase 0 stub signature. */
export function parsePgnToRepertoire(
  pgn: string,
  opts: { id: string; name: string; color: Color },
): Repertoire {
  return compilePgnToRepertoire(pgn, opts.name, opts.color, { id: opts.id });
}

/* -------------------------------------------------------------------------- */
/* Repertoire -> PGN                                                          */
/* -------------------------------------------------------------------------- */

function commentText(edge: RepertoireEdge): string {
  const parts: string[] = [];
  if (edge.comment) parts.push(edge.comment.replace(/[{}]/g, ''));
  const cal = edge.annotations.arrows
    .filter((a) => LETTER_BY_BRUSH[a.brush])
    .map((a) => `${LETTER_BY_BRUSH[a.brush]}${a.orig}${a.dest}`);
  const csl = edge.annotations.circles
    .filter((c) => LETTER_BY_BRUSH[c.brush])
    .map((c) => `${LETTER_BY_BRUSH[c.brush]}${c.square}`);
  if (cal.length) parts.push(`[%cal ${cal.join(',')}]`);
  if (csl.length) parts.push(`[%csl ${csl.join(',')}]`);
  return parts.join(' ');
}

/**
 * Export a repertoire as PGN. The first edge of each node is the main line, the rest are
 * variations. Every node is expanded once: a transposition reached again is written as its
 * move only (re-importing merges it back), which also makes repetition cycles safe.
 * `[%cal]`/`[%csl]` tags are re-emitted inside comments so the export round-trips.
 */
export function exportRepertoireToPgn(repertoire: Repertoire): string {
  const expanded = new Set<string>();
  const rootBlackToMove = repertoire.rootFen.split(' ')[1] === 'b';
  const q = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  const headers: string[] = [
    `[Event "${q(repertoire.name)}"]`,
    `[Site "VenomRep"]`,
    `[Result "*"]`,
    `[VenomRepId "${q(repertoire.id)}"]`,
    `[VenomRepColor "${repertoire.color}"]`,
  ];
  if (repertoire.rootFen !== normalizeFen(STANDARD_START_FEN)) {
    headers.push(`[SetUp "1"]`, `[FEN "${q(`${repertoire.rootFen} 0 1`)}"]`);
  }

  const moveText = (edge: RepertoireEdge, turn: Color, ply: number, forceNumber: boolean): string[] => {
    const out: string[] = [];
    const moveNo = Math.floor((ply + (rootBlackToMove ? 1 : 0)) / 2) + 1;
    if (turn === 'w') out.push(`${moveNo}.`);
    else if (forceNumber) out.push(`${moveNo}...`);

    const suffixNag = edge.nags.find((n) => NAG_SUFFIX[n] !== undefined);
    out.push(suffixNag === undefined ? edge.san : `${edge.san}${NAG_SUFFIX[suffixNag]}`);
    for (const n of edge.nags) if (n !== suffixNag) out.push(`$${n}`);
    const c = commentText(edge);
    if (c) out.push(`{${c}}`);
    return out;
  };

  /** Emit the line continuing from `fen`; `ply` counts from the root (0 = first move). */
  const emitLine = (fen: NormalizedFen, ply: number, forceNumber: boolean): string[] => {
    const out: string[] = [];
    let curFen = fen;
    let curPly = ply;
    let force = forceNumber;
    for (;;) {
      const node = repertoire.nodes[curFen];
      if (!node || node.edges.length === 0 || expanded.has(curFen)) break;
      expanded.add(curFen);
      const [main, ...alts] = node.edges as [RepertoireEdge, ...RepertoireEdge[]];
      out.push(...moveText(main, node.turn, curPly, force));
      force = commentText(main) !== '';
      for (const alt of alts) {
        const sub = [
          ...moveText(alt, node.turn, curPly, true),
          ...emitLine(alt.nextFen, curPly + 1, false),
        ];
        out.push(`(${sub.join(' ')})`);
        force = true; // black move after a variation needs "N..."
      }
      curFen = main.nextFen;
      curPly += 1;
    }
    return out;
  };

  const body = emitLine(repertoire.rootFen, 0, true);
  return `${headers.join('\n')}\n\n${wrap([...body, '*'].join(' '))}\n`;
}

/** Back-compat alias for the Phase 0 stub name. */
export const compileRepertoireToPgn = exportRepertoireToPgn;

function wrap(text: string, width = 90): string {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + word.length + 1 > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines.join('\n');
}
