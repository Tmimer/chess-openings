/**
 * Study Importer adapter layer & React hook.
 *
 * // @MERGE_SWAP_TO_CORE
 * This module implements a self-contained client-side Lichess Study fetcher,
 * multi-chapter PGN parser (with RAVs, NAGs, [%cal]/[%csl] annotations, and
 * model-game/intro heuristics), anti-bloat pruner, and conflict-aware DAG merger
 * conforming verbatim to `src/types/contracts.ts` (CONTRACTS.md Section 3).
 *
 * When `feat/overnight-core`'s `src/core/studyImport/` and FastAPI `/api/lichess/study/{id}`
 * are merged, swap the tagged adapter functions below to delegate directly to core.
 */

import { useCallback, useEffect, useState } from 'react';
import { Chess } from 'chess.js';
import type { Move } from 'chess.js';
import { createEmptyCard } from 'ts-fsrs';
import { getLichessToken } from '../core/lichessToken';
import { normalizeFen, parseComment, STANDARD_START_FEN } from '../core/pgnCompiler';
import { fromFsrsCard } from '../core/types';
import type {
  ArrowBrush,
  BoardAnnotation as CoreBoardAnnotation,
  Color,
  NormalizedFen,
  PersonalBook,
  Repertoire,
  RepertoireEdge,
  RepertoireNode,
} from '../core/types';
import type {
  BoardAnnotation as ContractBoardAnnotation,
  ParsedMoveNode,
  ParsedStudy,
  ParsedStudyChapter,
  PresetLichessStudy,
  RepertoireConflict,
  Side,
  StudyImportOptions,
  StudyMergePreview,
} from '../types/contracts';

/* -------------------------------------------------------------------------- */
/* Preset Lichess Studies (CONTRACTS.md Section 5)                            */
/* -------------------------------------------------------------------------- */

export const PRESET_LICHESS_STUDIES: readonly PresetLichessStudy[] = [
  {
    id: 'dfohWgXs',
    label: 'Smith-Morra Gambit (38 ch., Mayhem in the Morra)',
    side: 'white',
    openingGroup: 'Smith-Morra',
    url: 'https://lichess.org/study/dfohWgXs',
    notes: 'Prune Ch. 1–2 intro',
  },
  {
    id: '019ZNhcv',
    label: 'Smith-Morra In-Depth (25 ch., sidelines)',
    side: 'white',
    openingGroup: 'Smith-Morra',
    url: 'https://lichess.org/study/019ZNhcv',
    notes: 'Prune Ch. 24–25 games',
  },
  {
    id: 'r9njbiel',
    label: 'Scotch Gambit (49 ch., comprehensive)',
    side: 'white',
    openingGroup: 'Scotch Gambit',
    url: 'https://lichess.org/study/r9njbiel',
    notes: 'Prune Basics & Memorable Games',
  },
  {
    id: 'd05kyFwr',
    label: 'Scotch Gambit Compact (15 ch.)',
    side: 'white',
    openingGroup: 'Scotch Gambit',
    url: 'https://lichess.org/study/d05kyFwr',
    notes: 'Tighter core tree',
  },
  {
    id: 'eiZ1Cmyl',
    label: 'French Schlechter 3.Bd3 Core (8 ch.)',
    side: 'white',
    openingGroup: 'French Schlechter 3.Bd3',
    url: 'https://lichess.org/study/eiZ1Cmyl',
    notes: 'Fast core repertoire',
  },
  {
    id: 'wbF2k2HV',
    label: 'French Schlechter Ultimate Guide (17 ch.)',
    side: 'white',
    openingGroup: 'French Schlechter 3.Bd3',
    url: 'https://lichess.org/study/wbF2k2HV',
    notes: 'Sidelines & traps',
  },
  {
    id: 'j43moXo6',
    label: 'Sicilian Najdorf Core (8 ch.)',
    side: 'black',
    openingGroup: 'Sicilian Najdorf',
    url: 'https://lichess.org/study/j43moXo6',
    notes: 'Prune Ch. 1, 6, 8',
  },
  {
    id: 'YcFtDNCn',
    label: 'Sicilian Najdorf Skeleton (5 ch.)',
    side: 'black',
    openingGroup: 'Sicilian Najdorf',
    url: 'https://lichess.org/study/YcFtDNCn',
    notes: 'Compact base for Venom expansion',
  },
  {
    id: 'ziQkKAAk',
    label: "King's Indian Defense (Complete)",
    side: 'black',
    openingGroup: "King's Indian Defense",
    url: 'https://lichess.org/study/ziQkKAAk',
    notes: 'Cap depth at ply 28–32',
  },
] as const;

/* -------------------------------------------------------------------------- */
/* Helpers & Conversions                                                      */
/* -------------------------------------------------------------------------- */

const NORMALIZED_STANDARD_FEN = normalizeFen(STANDARD_START_FEN);
const STUDY_CACHE_TTL_MS = 15 * 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 60_000;

export const LICHESS_RATE_LIMIT_EVENT = 'venomrep:lichess-rate-limit';

export function sideToColor(side: Side): Color {
  return side === 'white' ? 'w' : 'b';
}

export function colorToSide(color: Color): Side {
  return color === 'w' ? 'white' : 'black';
}

/** Extract an 8-character Lichess study ID from a URL or bare ID string. */
export function extractStudyId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z0-9]{8}$/.test(trimmed)) return trimmed;
  const urlMatch = /lichess\.org\/study\/([A-Za-z0-9]{8})(?:[/?#.]|$)/i.exec(trimmed);
  return urlMatch ? urlMatch[1]! : null;
}

function toContractAnnotation(ann: CoreBoardAnnotation): ContractBoardAnnotation {
  const validColor = (b: string): ArrowBrush =>
    b === 'green' || b === 'red' || b === 'blue' || b === 'yellow' ? b : 'green';
  return {
    arrows: ann.arrows.map((a) => ({ from: a.orig, to: a.dest, color: validColor(a.brush) })),
    squares: ann.circles.map((c) => ({ square: c.square, color: validColor(c.brush) })),
  };
}

function toCoreAnnotation(ann: ContractBoardAnnotation): CoreBoardAnnotation {
  return {
    arrows: ann.arrows.map((a) => ({ orig: a.from, dest: a.to, brush: a.color })),
    circles: ann.squares.map((s) => ({ square: s.square, brush: s.color })),
  };
}

function mergeCoreAnnotations(a: CoreBoardAnnotation, b: CoreBoardAnnotation): CoreBoardAnnotation {
  const arrowMap = new Map(a.arrows.map((x) => [`${x.orig}${x.dest}:${x.brush}`, x]));
  for (const x of b.arrows) arrowMap.set(`${x.orig}${x.dest}:${x.brush}`, x);
  const circleMap = new Map(a.circles.map((x) => [`${x.square}:${x.brush}`, x]));
  for (const x of b.circles) circleMap.set(`${x.square}:${x.brush}`, x);
  return { arrows: [...arrowMap.values()], circles: [...circleMap.values()] };
}

function mergeComments(existing: string | undefined, incoming: string | undefined): string | undefined {
  const inc = incoming?.trim();
  if (!inc) return existing;
  const ex = existing?.trim();
  if (!ex) return inc;
  if (ex === inc || ex.includes(inc)) return ex;
  return `${ex} | ${inc}`;
}

/* -------------------------------------------------------------------------- */
/* Single-Concurrency Study Fetcher + 15-min Cache + 429 Cooldown             */
/* -------------------------------------------------------------------------- */

// @MERGE_SWAP_TO_CORE: Replace with `src/core/studyImport/` fetcher when core merges.
interface StudyCacheEntry {
  pgn: string;
  fetchedAt: string;
  cachedAtMs: number;
}

const studyPgnCache = new Map<string, StudyCacheEntry>();
let studyQueueTail: Promise<void> = Promise.resolve();
let studyRateLimitUntilMs = 0;

export function getLichessCooldownRemainingMs(nowMs = Date.now()): number {
  return Math.max(0, studyRateLimitUntilMs - nowMs);
}

export function recordLichessRateLimitCooldown(durationMs = RATE_LIMIT_COOLDOWN_MS, nowMs = Date.now()): void {
  studyRateLimitUntilMs = Math.max(studyRateLimitUntilMs, nowMs + durationMs);
  try {
    if (typeof globalThis.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      globalThis.dispatchEvent(
        new CustomEvent(LICHESS_RATE_LIMIT_EVENT, { detail: { untilMs: studyRateLimitUntilMs } }),
      );
    }
  } catch {
    // Ignore event errors in non-browser runtimes
  }
}

function enqueueStudyRequest<T>(task: () => Promise<T>): Promise<T> {
  const run = studyQueueTail.then(task, task);
  studyQueueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export interface FetchStudyPgnOptions {
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

// @MERGE_SWAP_TO_CORE: Replace proxy fallback logic once backend `/api/lichess/study/{id}` is canonical.
export async function fetchStudyPgn(
  studyId: string,
  opts: FetchStudyPgnOptions = {},
): Promise<{ studyId: string; pgn: string; fetchedAt: string; cached: boolean }> {
  const cached = studyPgnCache.get(studyId);
  if (cached && Date.now() - cached.cachedAtMs < STUDY_CACHE_TTL_MS) {
    return { studyId, pgn: cached.pgn, fetchedAt: cached.fetchedAt, cached: true };
  }

  return enqueueStudyRequest(async () => {
    const remaining = getLichessCooldownRemainingMs();
    if (remaining > 0) {
      throw new Error(
        `Lichess rate-limit cooldown active (${Math.ceil(remaining / 1000)}s remaining). Paste PGN directly or retry shortly.`,
      );
    }

    const fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    const base = (opts.apiBaseUrl ?? '').trim().replace(/\/+$/, '');
    const proxyUrl = `${base}/api/lichess/study/${encodeURIComponent(studyId)}`;

    // 1. Try FastAPI proxy first (CONTRACTS.md Section 4)
    try {
      const proxyRes = await fetchFn(proxyUrl, { signal: opts.signal });
      if (proxyRes.status === 429) {
        recordLichessRateLimitCooldown();
        throw new Error('Lichess returned HTTP 429 (rate limited). Enforcing 60s cooldown.');
      }
      if (proxyRes.ok) {
        const contentType = proxyRes.headers.get('content-type') ?? '';
        if (contentType.includes('application/json')) {
          const data = (await proxyRes.json()) as {
            studyId?: string;
            pgn?: string;
            fetchedAt?: string;
            cached?: boolean;
          };
          if (typeof data.pgn === 'string' && data.pgn.trim().length > 0) {
            const fetchedAt = data.fetchedAt ?? new Date().toISOString();
            studyPgnCache.set(studyId, { pgn: data.pgn, fetchedAt, cachedAtMs: Date.now() });
            return { studyId, pgn: data.pgn, fetchedAt, cached: Boolean(data.cached) };
          }
        }
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      if (err instanceof Error && /429/.test(err.message)) throw err;
      // Backend proxy not running locally — fall back to direct Lichess Study PGN export.
    }

    // 2. Fallback: Direct Lichess Study PGN API
    const directUrl = `https://lichess.org/api/study/${encodeURIComponent(studyId)}.pgn?comments=true&variations=true&clocks=false&orientation=true`;
    const token = getLichessToken();
    const headers: Record<string, string> = { Accept: 'application/x-chess-pgn, text/plain;q=0.9' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const directRes = await fetchFn(directUrl, { headers, signal: opts.signal });
    if (directRes.status === 429) {
      recordLichessRateLimitCooldown();
      throw new Error('Lichess returned HTTP 429 (rate limited). Enforcing 60s cooldown.');
    }
    if (!directRes.ok) {
      throw new Error(
        `Could not fetch Lichess study "${studyId}" (HTTP ${directRes.status}). Verify the study is public or paste its PGN below.`,
      );
    }
    const pgn = await directRes.text();
    if (!pgn.trim()) {
      throw new Error(`Lichess study "${studyId}" returned an empty PGN.`);
    }
    const fetchedAt = new Date().toISOString();
    studyPgnCache.set(studyId, { pgn, fetchedAt, cachedAtMs: Date.now() });
    return { studyId, pgn, fetchedAt, cached: false };
  });
}

/* -------------------------------------------------------------------------- */
/* Multi-Chapter PGN Study Parser                                             */
/* -------------------------------------------------------------------------- */

// @MERGE_SWAP_TO_CORE: Replace with `src/core/studyImport/pgnStudyParser.ts` when merged.
type StudyToken =
  | { t: 'tag'; name: string; value: string }
  | { t: 'move'; san: string; nags: number[] }
  | { t: 'nag'; n: number }
  | { t: 'comment'; text: string }
  | { t: 'open' }
  | { t: 'close' }
  | { t: 'result'; value: string };

const SUFFIX_NAGS: Record<string, number> = { '!': 1, '?': 2, '!!': 3, '??': 4, '!?': 5, '?!': 6 };

const TOKEN_RULES: Array<[RegExp, (m: RegExpExecArray) => StudyToken | null]> = [
  [/\s+/y, () => null],
  [/\{([^}]*)\}/y, (m) => ({ t: 'comment', text: m[1] ?? '' })],
  [/;([^\n]*)/y, (m) => ({ t: 'comment', text: m[1] ?? '' })],
  [/%[^\n]*/y, () => null],
  [
    /\[\s*(\w+)\s+"((?:[^"\\]|\\.)*)"\s*\]/y,
    (m) => ({ t: 'tag', name: m[1]!, value: (m[2] ?? '').replace(/\\(.)/g, '$1') }),
  ],
  [/\(/y, () => ({ t: 'open' })],
  [/\)/y, () => ({ t: 'close' })],
  [/\$(\d+)/y, (m) => ({ t: 'nag', n: Number(m[1]) })],
  [/(?:1-0|0-1|1\/2-1\/2|\*)(?![\w/-])/y, (m) => ({ t: 'result', value: m[0]! })],
  [/\d+\s*\.+/y, () => null],
  [/[!?]{1,2}/y, (m) => ({ t: 'nag', n: SUFFIX_NAGS[m[0]!] ?? 0 })],
  [
    /([A-Za-z0-9][A-Za-z0-9=+#:-]*)([!?]{0,2})/y,
    (m) => {
      const raw = m[1]!;
      const san = /^[O0](-[O0]){1,2}/.test(raw) ? raw.replace(/0/g, 'O') : raw;
      return { t: 'move', san, nags: m[2] ? [SUFFIX_NAGS[m[2]!]!] : [] };
    },
  ],
];

function tokenizeStudyPgn(pgn: string): StudyToken[] {
  const tokens: StudyToken[] = [];
  const src = pgn.replace(/^\uFEFF/, '');
  let i = 0;
  outer: while (i < src.length) {
    for (const [re, build] of TOKEN_RULES) {
      re.lastIndex = i;
      const m = re.exec(src);
      if (m && m[0].length > 0) {
        const tok = build(m);
        if (tok) tokens.push(tok);
        i += m[0].length;
        continue outer;
      }
    }
    // Skip unexpected single control/punctuation char gracefully so real Lichess study quirks don't crash UI
    i += 1;
  }
  return tokens;
}

/** Split multi-game PGN text into per-chapter slices (safe across `{...}` comments). */
function splitRawChapters(pgn: string): string[] {
  const src = pgn.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!src) return [];

  const chapters: string[] = [];
  let start = 0;
  let inComment = false;
  let seenMovesSinceHeader = false;
  let i = 0;

  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '{') {
      inComment = true;
      i += 1;
      continue;
    }
    if (ch === '}') {
      inComment = false;
      i += 1;
      continue;
    }
    if (!inComment) {
      const atLineStart = i === 0 || src[i - 1] === '\n';
      if (atLineStart && ch === '[' && /^\[\s*\w+\s+"/.test(src.slice(i, i + 40))) {
        if (seenMovesSinceHeader) {
          const chunk = src.slice(start, i).trim();
          if (chunk) chapters.push(chunk);
          start = i;
          seenMovesSinceHeader = false;
        }
        const nl = src.indexOf('\n', i);
        i = nl === -1 ? src.length : nl + 1;
        continue;
      }
      if (!/\s/.test(ch)) {
        seenMovesSinceHeader = true;
      }
    }
    i += 1;
  }

  const tail = src.slice(start).trim();
  if (tail) chapters.push(tail);
  return chapters;
}

function isNamedPlayer(val: string | undefined): boolean {
  if (!val) return false;
  const t = val.trim().toLowerCase();
  if (!t || t === '?' || t === 'white' || t === 'black' || t === 'nn' || t === 'anonymous' || t === 'unknown') {
    return false;
  }
  return /[a-z]{2,}/i.test(t);
}

function deriveChapterTitle(headers: Record<string, string>, index: number): string {
  if (headers.ChapterName?.trim()) return headers.ChapterName.trim();
  const ev = headers.Event?.trim();
  if (ev && ev !== '?') {
    const colonIdx = ev.indexOf(':');
    if (colonIdx > 0 && colonIdx < ev.length - 1) {
      return ev.slice(colonIdx + 1).trim();
    }
    return ev;
  }
  if (isNamedPlayer(headers.White) && isNamedPlayer(headers.Black)) {
    return `${headers.White} vs ${headers.Black}`;
  }
  return `Chapter ${index + 1}`;
}

function extractChapterId(headers: Record<string, string>): string | undefined {
  const url = headers.ChapterURL || headers.Site || '';
  const m = /lichess\.org\/study\/[A-Za-z0-9]{8}\/([A-Za-z0-9]{8})/i.exec(url);
  return m ? m[1] : undefined;
}

function parseSingleChapter(rawChapterPgn: string, chapterIndex: number): ParsedStudyChapter {
  const tokens = tokenizeStudyPgn(rawChapterPgn);
  const headers: Record<string, string> = {};
  let pos = 0;

  while (pos < tokens.length && tokens[pos]!.t === 'tag') {
    const tok = tokens[pos] as Extract<StudyToken, { t: 'tag' }>;
    headers[tok.name] = tok.value;
    pos += 1;
  }

  let startingFullFen = STANDARD_START_FEN;
  let startingFenNorm: string = NORMALIZED_STANDARD_FEN;
  let isCustomStartFen = false;

  if (headers.FEN?.trim()) {
    try {
      const normalized = normalizeFen(headers.FEN.trim());
      startingFenNorm = normalized;
      const fields = headers.FEN.trim().split(/\s+/);
      startingFullFen = fields.length >= 6 ? fields.slice(0, 6).join(' ') : `${normalized} 0 1`;
      isCustomStartFen = normalized !== NORMALIZED_STANDARD_FEN;
    } catch {
      // Fallback to standard start FEN if malformed header
    }
  }

  const orientation: Side =
    headers.Orientation?.trim().toLowerCase() === 'black' ? 'black' : 'white';

  let nodeCounter = 0;
  let totalPlies = 0;
  let maxDepthPly = 0;
  let branchCount = 0;
  let resultToken = headers.Result?.trim() || '*';

  const rootNodes: ParsedMoveNode[] = [];

  const parseLine = (
    startFullFen: string,
    parentNode: ParsedMoveNode | null,
    startPly: number,
    isMainlineBranch: boolean,
    depth: number,
  ): void => {
    let curFullFen = startFullFen;
    let prevFullFen: string | null = null;
    let prevParentNode: ParsedMoveNode | null = parentNode;
    let currentParentNode: ParsedMoveNode | null = parentNode;
    let lastCreatedNode: ParsedMoveNode | null = null;
    let ply = startPly;

    while (pos < tokens.length) {
      const tok = tokens[pos]!;
      if (tok.t === 'tag') {
        pos += 1;
        continue;
      }
      if (tok.t === 'result') {
        resultToken = tok.value;
        pos += 1;
        if (depth === 0) break;
        continue;
      }
      if (tok.t === 'close') {
        pos += 1;
        if (depth > 0) return;
        continue;
      }
      if (tok.t === 'open') {
        pos += 1;
        if (prevFullFen !== null) {
          branchCount += 1;
          parseLine(prevFullFen, prevParentNode, ply - 1, false, depth + 1);
        } else {
          // Variation before any move — consume gracefully
          parseLine(curFullFen, parentNode, ply, false, depth + 1);
        }
        continue;
      }
      if (tok.t === 'nag') {
        pos += 1;
        if (lastCreatedNode && tok.n > 0 && !lastCreatedNode.nags.includes(tok.n)) {
          lastCreatedNode.nags.push(tok.n);
        }
        continue;
      }
      if (tok.t === 'comment') {
        pos += 1;
        if (lastCreatedNode) {
          const parsed = parseComment(tok.text);
          if (parsed.text) {
            lastCreatedNode.comment = mergeComments(lastCreatedNode.comment, parsed.text);
          }
          const incomingAnn = toContractAnnotation(parsed.annotations);
          if (incomingAnn.arrows.length > 0 || incomingAnn.squares.length > 0) {
            const combined = mergeCoreAnnotations(
              toCoreAnnotation(lastCreatedNode.annotations),
              parsed.annotations,
            );
            lastCreatedNode.annotations = toContractAnnotation(combined);
          }
        }
        continue;
      }
      if (tok.t === 'move') {
        pos += 1;
        const chess = new Chess(curFullFen);
        let mv: Move | null = null;
        try {
          mv = chess.move(tok.san);
        } catch {
          mv = null;
        }
        if (!mv) {
          // Skip unparsable token without failing the whole study import
          continue;
        }
        const nextFullFen = chess.fen();
        const parentNorm = normalizeFen(curFullFen);
        const nextNorm = normalizeFen(nextFullFen);
        const nextPly = ply + 1;

        const moveNode: ParsedMoveNode = {
          id: `ch${chapterIndex}-n${++nodeCounter}`,
          fen: nextNorm,
          parentFen: parentNorm,
          san: mv.san,
          uci: `${mv.from}${mv.to}${mv.promotion ?? ''}`,
          ply: nextPly,
          nags: [...tok.nags],
          annotations: { arrows: [], squares: [] },
          isMainline: isMainlineBranch,
          children: [],
        };

        if (currentParentNode) {
          currentParentNode.children.push(moveNode);
        } else {
          rootNodes.push(moveNode);
        }

        totalPlies += 1;
        if (nextPly > maxDepthPly) maxDepthPly = nextPly;

        prevFullFen = curFullFen;
        prevParentNode = currentParentNode;
        curFullFen = nextFullFen;
        currentParentNode = moveNode;
        lastCreatedNode = moveNode;
        ply = nextPly;
      }
    }
  };

  parseLine(startingFullFen, null, 0, true, 0);

  const title = deriveChapterTitle(headers, chapterIndex);
  const hasRealPlayers = isNamedPlayer(headers.White) && isNamedPlayer(headers.Black);
  const hasGameResult = resultToken === '1-0' || resultToken === '0-1' || resultToken === '1/2-1/2';
  const hasElo = Boolean(headers.WhiteElo?.trim() || headers.BlackElo?.trim());
  const titleLooksLikeGame = /\b(model|memorable|example|illustrative|famous)\s+game\b|\bvs\.?\b/i.test(title);
  const titleLooksLikeIntro = /\b(intro|introduction|overview|basics|welcome|how to use)\b/i.test(title);

  const likelyIntroOnly = totalPlies < 3 || (totalPlies <= 4 && titleLooksLikeIntro);
  const likelyModelGame =
    !likelyIntroOnly &&
    ((maxDepthPly > 28 && branchCount <= 2) ||
      (hasRealPlayers && hasGameResult && maxDepthPly >= 16 && branchCount <= 3) ||
      (hasElo && maxDepthPly >= 16 && branchCount <= 3) ||
      (titleLooksLikeGame && maxDepthPly >= 14 && branchCount <= 2));

  return {
    chapterIndex,
    chapterId: extractChapterId(headers),
    title,
    event: headers.Event,
    orientation,
    startingFen: startingFenNorm,
    isCustomStartFen,
    totalPlies,
    maxDepthPly,
    branchCount,
    likelyModelGame,
    likelyIntroOnly,
    rootNodes,
    rawPgn: rawChapterPgn,
  };
}

// @MERGE_SWAP_TO_CORE: Swap with `parseStudyPgn` from `src/core/studyImport/` when merged.
export function parseStudyPgn(
  rawPgn: string,
  studyId = 'pasted-pgn',
  sourceUrl = '',
): ParsedStudy {
  const rawChapters = splitRawChapters(rawPgn);
  const chapters = rawChapters.map((chunk, idx) => parseSingleChapter(chunk, idx));
  return {
    studyId,
    sourceUrl: sourceUrl || (studyId !== 'pasted-pgn' ? `https://lichess.org/study/${studyId}` : 'pasted://pgn'),
    fetchedAt: new Date().toISOString(),
    chapters,
  };
}

/** Smart default chapter selection: auto-uncheck model games, intro-only, and custom FEN chapters. */
export function getSmartDefaultChapterIndices(
  study: ParsedStudy,
  includeCustomStartFens = false,
): number[] {
  return study.chapters
    .filter(
      (ch) =>
        !ch.likelyModelGame &&
        !ch.likelyIntroOnly &&
        (includeCustomStartFens || !ch.isCustomStartFen),
    )
    .map((ch) => ch.chapterIndex);
}

/* -------------------------------------------------------------------------- */
/* Anti-Bloat Pruner, Conflict Detector & DAG Merger                          */
/* -------------------------------------------------------------------------- */

interface CollectedIncomingEdge {
  parentFen: NormalizedFen;
  nextFen: NormalizedFen;
  uci: string;
  san: string;
  nags: number[];
  comment?: string;
  annotations: CoreBoardAnnotation;
  chapterTitle: string;
  isMainline: boolean;
}

interface TraversalOutput {
  edgesByParent: Map<NormalizedFen, Map<string, CollectedIncomingEdge>>;
  visitedFens: Set<NormalizedFen>;
  transpositionMergesCount: number;
  prunedBranchesCount: number;
}

function estimateOpponentEdgeReachProb(
  parentFen: NormalizedFen,
  edgeUci: string,
  siblingCount: number,
  personalBook?: PersonalBook | null,
): number {
  const pNode = personalBook?.nodes[parentFen];
  if (pNode && pNode.totalGames > 0) {
    const oppStat = pNode.opponentMoves[edgeUci];
    if (oppStat) {
      return oppStat.games / pNode.totalGames;
    }
    return 0;
  }
  return siblingCount > 0 ? 1 / siblingCount : 1;
}

function collectStudyEdges(
  study: ParsedStudy,
  options: StudyImportOptions,
  existingRepertoire: Repertoire | null,
  personalBook?: PersonalBook | null,
): TraversalOutput {
  const selectedSet = new Set(options.selectedChapterIndices);
  const edgesByParent = new Map<NormalizedFen, Map<string, CollectedIncomingEdge>>();
  const visitedFens = new Set<NormalizedFen>();
  const repColor = sideToColor(options.repertoireSide);

  let transpositionMergesCount = 0;
  let prunedBranchesCount = 0;

  const existingNodes = existingRepertoire?.nodes ?? {};

  const recordEdge = (parentFen: NormalizedFen, node: ParsedMoveNode, chapterTitle: string) => {
    const nextFen = node.fen as NormalizedFen;
    let map = edgesByParent.get(parentFen);
    if (!map) {
      map = new Map<string, CollectedIncomingEdge>();
      edgesByParent.set(parentFen, map);
    }

    const coreAnn = toCoreAnnotation(node.annotations);
    const existingEdge = map.get(node.uci);
    if (!existingEdge) {
      map.set(node.uci, {
        parentFen,
        nextFen,
        uci: node.uci,
        san: node.san,
        nags: [...node.nags],
        comment: node.comment,
        annotations: coreAnn,
        chapterTitle,
        isMainline: node.isMainline,
      });
    } else {
      for (const n of node.nags) {
        if (!existingEdge.nags.includes(n)) existingEdge.nags.push(n);
      }
      existingEdge.comment = mergeComments(existingEdge.comment, node.comment);
      existingEdge.annotations = mergeCoreAnnotations(existingEdge.annotations, coreAnn);
      if (node.isMainline) existingEdge.isMainline = true;
    }
  };

  for (const ch of study.chapters) {
    if (!selectedSet.has(ch.chapterIndex)) continue;
    if (!options.includeCustomStartFens && ch.isCustomStartFen) {
      prunedBranchesCount += Math.max(1, ch.branchCount + 1);
      continue;
    }
    if (options.stripModelGames && ch.likelyModelGame) {
      prunedBranchesCount += Math.max(1, ch.branchCount + 1);
      continue;
    }

    const startFen = ch.startingFen as NormalizedFen;
    visitedFens.add(startFen);

    const walk = (nodes: ParsedMoveNode[], reachProb: number) => {
      for (const node of nodes) {
        if (options.maxPlyDepth > 0 && node.ply > options.maxPlyDepth) {
          prunedBranchesCount += 1;
          continue;
        }

        const parentFen = node.parentFen as NormalizedFen;
        const nextFen = node.fen as NormalizedFen;
        const parentTurn: Color = parentFen.split(' ')[1] === 'b' ? 'b' : 'w';

        let nextReachProb = reachProb;
        if (
          options.minReachProbability &&
          options.minReachProbability > 0 &&
          parentTurn !== repColor
        ) {
          const stepProb = estimateOpponentEdgeReachProb(
            parentFen,
            node.uci,
            nodes.length,
            personalBook,
          );
          nextReachProb = reachProb * stepProb;
          if (nextReachProb < options.minReachProbability) {
            prunedBranchesCount += 1;
            continue;
          }
        }

        const alreadySeenEdge = edgesByParent.get(parentFen)?.has(node.uci) ?? false;
        const alreadyInExistingOrStudy = visitedFens.has(nextFen) || Boolean(existingNodes[nextFen]);
        if (!alreadySeenEdge && alreadyInExistingOrStudy) {
          transpositionMergesCount += 1;
        }

        visitedFens.add(parentFen);
        visitedFens.add(nextFen);
        recordEdge(parentFen, node, ch.title);

        if (node.children.length > 0) {
          walk(node.children, nextReachProb);
        }
      }
    };

    walk(ch.rootNodes, 1);
  }

  return { edgesByParent, visitedFens, transpositionMergesCount, prunedBranchesCount };
}

// @MERGE_SWAP_TO_CORE: Swap with `previewStudyMerge` from `src/core/studyImport/` when merged.
export function computeStudyMergePreview(
  study: ParsedStudy,
  existingRepertoire: Repertoire | null,
  options: StudyImportOptions,
  personalBook?: PersonalBook | null,
): StudyMergePreview {
  const { edgesByParent, visitedFens, transpositionMergesCount, prunedBranchesCount } =
    collectStudyEdges(study, options, existingRepertoire, personalBook);

  const existingNodes = existingRepertoire?.nodes ?? {};
  const repColor = sideToColor(options.repertoireSide);

  let newPositionsCount = 0;
  for (const fen of visitedFens) {
    if (!existingNodes[fen]) newPositionsCount += 1;
  }

  let preservedFsrsCardsCount = 0;
  for (const node of Object.values(existingNodes)) {
    if (node.card) preservedFsrsCardsCount += 1;
  }

  const conflicts: RepertoireConflict[] = [];
  for (const [parentFen, incomingMap] of edgesByParent.entries()) {
    const existingNode = existingNodes[parentFen];
    if (!existingNode || existingNode.turn !== repColor || existingNode.edges.length === 0) continue;

    const existingPrimary = existingNode.edges[0]!;
    const incomingList = [...incomingMap.values()];
    const preferredIncoming = incomingList.find((e) => e.isMainline) ?? incomingList[0];
    if (!preferredIncoming) continue;

    // Conflict occurs when incoming study proposes a different primary move at a user-turn node
    // that isn't already covered as the primary move in the existing repertoire.
    if (
      preferredIncoming.uci !== existingPrimary.uci &&
      !existingNode.edges.some((e) => e.uci === preferredIncoming.uci)
    ) {
      conflicts.push({
        fen: parentFen,
        repertoireSide: options.repertoireSide,
        existingMoveUci: existingPrimary.uci,
        existingMoveSan: existingPrimary.san,
        incomingMoveUci: preferredIncoming.uci,
        incomingMoveSan: preferredIncoming.san,
        incomingComment: preferredIncoming.comment,
        chapterTitle: preferredIncoming.chapterTitle,
        resolution:
          options.conflictStrategy === 'keep_existing'
            ? 'keep_existing'
            : options.conflictStrategy === 'overwrite_with_study'
              ? 'use_incoming'
              : options.conflictStrategy === 'keep_both_as_sideline'
                ? 'keep_both'
                : undefined,
      });
    }
  }

  return {
    studyId: study.studyId,
    newPositionsCount,
    transpositionMergesCount,
    prunedBranchesCount,
    preservedFsrsCardsCount,
    conflicts,
  };
}

export interface StudyImportApplyResult {
  repertoire: Repertoire;
  newlyAddedTrainableNodes: RepertoireNode[];
  newPositionsCount: number;
  newCardsQueuedCount: number;
  transpositionMergesCount: number;
  prunedBranchesCount: number;
  conflictsResolvedCount: number;
  preservedFsrsCardsCount: number;
}

// @MERGE_SWAP_TO_CORE: Swap with `mergeStudyIntoRepertoire` from `src/core/studyImport/` when merged.
export function applyStudyMerge(
  study: ParsedStudy,
  targetRepertoire: Repertoire | null,
  newRepertoireName: string,
  options: StudyImportOptions,
  resolvedConflicts: readonly RepertoireConflict[],
  personalBook?: PersonalBook | null,
  now: Date = new Date(),
): StudyImportApplyResult {
  const repColor = sideToColor(options.repertoireSide);
  const { edgesByParent, visitedFens, transpositionMergesCount, prunedBranchesCount } =
    collectStudyEdges(study, options, targetRepertoire, personalBook);

  const conflictResolutionByFen = new Map<string, RepertoireConflict['resolution']>();
  for (const c of resolvedConflicts) {
    conflictResolutionByFen.set(c.fen, c.resolution ?? 'keep_existing');
  }

  const rootFen: NormalizedFen =
    targetRepertoire?.rootFen ??
    ((study.chapters.find((c) => options.selectedChapterIndices.includes(c.chapterIndex))
      ?.startingFen ?? NORMALIZED_STANDARD_FEN) as NormalizedFen);

  const id = targetRepertoire?.id ?? globalThis.crypto.randomUUID();
  const clonedNodes: Record<NormalizedFen, RepertoireNode> = {};
  const hadCardBefore = new Set<NormalizedFen>();
  const hadNodeBefore = new Set<NormalizedFen>();

  if (targetRepertoire) {
    for (const [fenKey, node] of Object.entries(targetRepertoire.nodes) as Array<
      [NormalizedFen, RepertoireNode]
    >) {
      hadNodeBefore.add(fenKey);
      if (node.card) hadCardBefore.add(fenKey);
      clonedNodes[fenKey] = {
        ...node,
        edges: node.edges.map((e) => ({
          ...e,
          nags: [...e.nags],
          annotations: {
            arrows: [...e.annotations.arrows],
            circles: [...e.annotations.circles],
          },
        })),
        card: node.card ? { ...node.card } : undefined,
      };
    }
  }

  const ensureNode = (fen: NormalizedFen): RepertoireNode => {
    let node = clonedNodes[fen];
    if (!node) {
      node = { fen, turn: fen.split(' ')[1] === 'b' ? 'b' : 'w', edges: [] };
      clonedNodes[fen] = node;
    }
    return node;
  };

  ensureNode(rootFen);

  let conflictsResolvedCount = 0;

  for (const [parentFen, incomingMap] of edgesByParent.entries()) {
    const node = ensureNode(parentFen);
    const resolution = conflictResolutionByFen.get(parentFen);
    const incomingList = [...incomingMap.values()];

    if (resolution) {
      conflictsResolvedCount += 1;
      if (resolution === 'keep_existing') {
        continue;
      }
      if (resolution === 'use_incoming') {
        const primaryIncoming = incomingList.find((e) => e.isMainline) ?? incomingList[0]!;
        ensureNode(primaryIncoming.nextFen);
        const newEdge: RepertoireEdge = {
          uci: primaryIncoming.uci,
          san: primaryIncoming.san,
          nextFen: primaryIncoming.nextFen,
          nags: [...primaryIncoming.nags],
          comment: primaryIncoming.comment,
          annotations: primaryIncoming.annotations,
          addedAt: now.getTime(),
        };
        // Replace conflicting primary edge with incoming study edge, keeping existing FSRS card intact
        node.edges = [newEdge, ...node.edges.slice(1).filter((e) => e.uci !== newEdge.uci)];
        node.edgeOrderAt = now.getTime();
        continue;
      }
      // 'keep_both' falls through to append incoming move(s) as sideline(s)
    }

    for (const inc of incomingList) {
      ensureNode(inc.nextFen);
      const existing = node.edges.find((e) => e.uci === inc.uci);
      if (existing) {
        for (const n of inc.nags) {
          if (!existing.nags.includes(n)) existing.nags.push(n);
        }
        existing.comment = mergeComments(existing.comment, inc.comment);
        existing.annotations = mergeCoreAnnotations(existing.annotations, inc.annotations);
      } else {
        node.edges.push({
          uci: inc.uci,
          san: inc.san,
          nextFen: inc.nextFen,
          nags: [...inc.nags],
          comment: inc.comment,
          annotations: inc.annotations,
          addedAt: now.getTime(),
        });
      }
    }
  }

  // Compute reachable nodes from rootFen (plus custom-FEN chapter roots when enabled)
  // so rejected conflict branches never leave orphan nodes or stray FSRS cards.
  const reachable = new Set<NormalizedFen>();
  const bfsQueue: NormalizedFen[] = [rootFen];
  if (options.includeCustomStartFens) {
    for (const ch of study.chapters) {
      if (options.selectedChapterIndices.includes(ch.chapterIndex) && ch.isCustomStartFen) {
        bfsQueue.push(ch.startingFen as NormalizedFen);
      }
    }
  }
  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift()!;
    if (reachable.has(cur)) continue;
    const node = clonedNodes[cur];
    if (!node) continue;
    reachable.add(cur);
    for (const edge of node.edges) {
      if (!reachable.has(edge.nextFen)) bfsQueue.push(edge.nextFen);
    }
  }

  for (const fenKey of Object.keys(clonedNodes) as NormalizedFen[]) {
    if (!reachable.has(fenKey) && !hadNodeBefore.has(fenKey)) {
      delete clonedNodes[fenKey];
    }
  }

  const newlyAddedTrainableNodes: RepertoireNode[] = [];
  let newPositionsCount = 0;

  for (const fen of visitedFens) {
    if (!hadNodeBefore.has(fen) && clonedNodes[fen]) {
      newPositionsCount += 1;
    }
  }

  for (const node of Object.values(clonedNodes)) {
    if (node.turn === repColor && node.edges.length > 0 && !node.card) {
      node.card = fromFsrsCard(createEmptyCard(now), {
        nodeFen: node.fen,
        repertoireId: id,
      });
      newlyAddedTrainableNodes.push(node);
    }
  }

  const updatedRepertoire: Repertoire = {
    id,
    name: targetRepertoire?.name ?? (newRepertoireName.trim() || `Study ${study.studyId}`),
    color: targetRepertoire?.color ?? repColor,
    rootFen,
    nodes: clonedNodes,
    updatedAt: now.getTime(),
    deletedEdges: targetRepertoire?.deletedEdges ? { ...targetRepertoire.deletedEdges } : undefined,
  };

  return {
    repertoire: updatedRepertoire,
    newlyAddedTrainableNodes,
    newPositionsCount,
    newCardsQueuedCount: newlyAddedTrainableNodes.length,
    transpositionMergesCount,
    prunedBranchesCount,
    conflictsResolvedCount,
    preservedFsrsCardsCount: hadCardBefore.size,
  };
}

/* -------------------------------------------------------------------------- */
/* React Hook                                                                 */
/* -------------------------------------------------------------------------- */

export interface UseStudyImporterOptions {
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
}

export function useStudyImporter(opts: UseStudyImporterOptions = {}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [parsedStudy, setParsedStudy] = useState<ParsedStudy | null>(null);
  const [cooldownSec, setCooldownSec] = useState<number>(() =>
    Math.ceil(getLichessCooldownRemainingMs() / 1000),
  );

  useEffect(() => {
    const syncCooldown = () => {
      setCooldownSec(Math.ceil(getLichessCooldownRemainingMs() / 1000));
    };
    const interval = setInterval(syncCooldown, 1000);
    globalThis.addEventListener?.(LICHESS_RATE_LIMIT_EVENT, syncCooldown);
    return () => {
      clearInterval(interval);
      globalThis.removeEventListener?.(LICHESS_RATE_LIMIT_EVENT, syncCooldown);
    };
  }, []);

  const loadFromStudyUrlOrId = useCallback(
    async (input: string): Promise<ParsedStudy | null> => {
      const id = extractStudyId(input);
      if (!id) {
        setError('Enter a valid Lichess Study URL (https://lichess.org/study/XXXXXXXX) or 8-character Study ID.');
        return null;
      }
      setLoading(true);
      setError(null);
      try {
        const res = await fetchStudyPgn(id, { apiBaseUrl: opts.apiBaseUrl, fetchFn: opts.fetchFn });
        const parsed = parseStudyPgn(res.pgn, id, `https://lichess.org/study/${id}`);
        if (parsed.chapters.length === 0) {
          throw new Error('No chapters found in the fetched Lichess study PGN.');
        }
        setParsedStudy(parsed);
        return parsed;
      } catch (err) {
        setCooldownSec(Math.ceil(getLichessCooldownRemainingMs() / 1000));
        setError(err instanceof Error ? err.message : 'Failed to load Lichess study.');
        return null;
      } finally {
        setLoading(false);
      }
    },
    [opts.apiBaseUrl, opts.fetchFn],
  );

  const loadFromRawPgn = useCallback((rawPgn: string, label = 'pasted-pgn'): ParsedStudy | null => {
    setError(null);
    if (!rawPgn.trim()) {
      setError('Paste PGN text or drop a .pgn file before continuing.');
      return null;
    }
    try {
      const parsed = parseStudyPgn(rawPgn, label, 'pasted://pgn');
      if (parsed.chapters.length === 0) {
        setError('Could not find any valid PGN chapters in the provided text.');
        return null;
      }
      setParsedStudy(parsed);
      return parsed;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to parse PGN.');
      return null;
    }
  }, []);

  const resetStudy = useCallback(() => {
    setParsedStudy(null);
    setError(null);
  }, []);

  return {
    loading,
    error,
    setError,
    parsedStudy,
    cooldownSec,
    loadFromStudyUrlOrId,
    loadFromRawPgn,
    resetStudy,
  };
}
