/**
 * Anti-bloat filter for parsed studies. Pure: the input study is never changed.
 *
 * Chapters that go: not selected, no moves, custom start position (unless `includeCustomStartFens`),
 * model games (if `stripModelGames`).
 *
 * Moves that go, each with everything after it:
 * - deeper than `maxPlyDepth`;
 * - the repertoire owner's own mistakes: marked `?` or `??`, or `?!` when it isn't the author's first choice.
 *   The drill accepts every repertoire move as correct, so `8. Qe2? (8. h3!)` must only leave `8. h3!`;
 * - opponent replies reached in fewer than `minReachProbability` of games. Only the opponent's choices count;
 *   your own moves on a kept branch always stay. Positions without enough game data are kept.
 */
import type { ParsedMoveNode, ParsedStudy, ParsedStudyChapter, Side, StudyImportOptions } from '../../types/contracts';
import type { LichessExplorerResponse } from '../lichessAutoBuilder';
import type { NormalizedFen, PersonalBook } from '../types';
import { measureMoveTree } from './studyParser';

/** Positions with fewer games than this say nothing about how often a reply is played. */
export const MIN_REACH_SAMPLE_GAMES = 30;

export interface PruneContext {
  /** The player's own games. Used first. */
  personalBook?: PersonalBook | null;
  /** Already loaded explorer data for a position (no network access here). Used when the book has too little. */
  explorer?: (fen: NormalizedFen) => LichessExplorerResponse | undefined;
}

export type ChapterPruneReason = 'no-moves' | 'custom-start-fen' | 'model-game';

export interface PrunedStudy {
  /** Same study with only the kept chapters and moves. */
  study: ParsedStudy;
  /** Cut-off points, plus the top-level lines of selected chapters that were dropped whole. */
  prunedBranchesCount: number;
  /** All moves removed from selected chapters. */
  prunedNodesCount: number;
  /** Selected chapters that were dropped whole. */
  prunedChapters: Array<{ chapterIndex: number; title: string; reason: ChapterPruneReason }>;
}

export function isSideToMove(fen: string, side: Side): boolean {
  return (fen.split(' ')[1] === 'b') === (side === 'black');
}

function chapterPruneReason(chapter: ParsedStudyChapter, options: StudyImportOptions): ChapterPruneReason | null {
  if (chapter.rootNodes.length === 0) return 'no-moves';
  if (chapter.isCustomStartFen && !options.includeCustomStartFens) return 'custom-start-fen';
  if (chapter.likelyModelGame && options.stripModelGames) return 'model-game';
  return null;
}

function isOwnMistake(node: ParsedMoveNode, index: number, side: Side): boolean {
  if (!isSideToMove(node.parentFen, side)) return false;
  return node.nags.includes(2) || node.nags.includes(4) || (node.nags.includes(6) && index > 0);
}

/** Share (0..1) of games in which the opponent plays `uci` in `fen`, or `null` without enough data. */
function replyShare(fen: NormalizedFen, uci: string, context: PruneContext): number | null {
  const replies = Object.values(context.personalBook?.nodes[fen]?.opponentMoves ?? {});
  const personalTotal = replies.reduce((sum, m) => sum + m.games, 0);
  if (personalTotal >= MIN_REACH_SAMPLE_GAMES) {
    return (replies.find((m) => m.uci === uci)?.games ?? 0) / personalTotal;
  }
  const moves = context.explorer?.(fen)?.moves ?? [];
  const games = (m: { white: number; draws: number; black: number }) => m.white + m.draws + m.black;
  const explorerTotal = moves.reduce((sum, m) => sum + games(m), 0);
  if (explorerTotal < MIN_REACH_SAMPLE_GAMES) return null;
  const move = moves.find((m) => m.uci === uci);
  return move ? games(move) / explorerTotal : 0;
}

/** Apply `options` (and optional game data) to a parsed study. */
export function pruneStudy(study: ParsedStudy, options: StudyImportOptions, context: PruneContext = {}): PrunedStudy {
  const side = options.repertoireSide;
  const maxPly = options.maxPlyDepth > 0 ? options.maxPlyDepth : Infinity;
  const minReach = options.minReachProbability ?? 0;
  const selected = new Set(options.selectedChapterIndices);
  const chapters: ParsedStudyChapter[] = [];
  const prunedChapters: PrunedStudy['prunedChapters'] = [];
  let prunedBranchesCount = 0;
  let prunedNodesCount = 0;

  const keepReach = (node: ParsedMoveNode, reach: number): number | null => {
    if (minReach <= 0 || isSideToMove(node.parentFen, side)) return reach;
    const next = reach * (replyShare(node.parentFen as NormalizedFen, node.uci, context) ?? 1);
    return next < minReach ? null : next;
  };

  const pruneTree = (roots: ParsedMoveNode[]): ParsedMoveNode[] => {
    const result: ParsedMoveNode[] = [];
    const stack = [{ from: roots, to: result, reach: 1 }];
    while (stack.length > 0) {
      const { from, to, reach } = stack.pop()!;
      from.forEach((node, index) => {
        const nextReach = node.ply > maxPly || isOwnMistake(node, index, side) ? null : keepReach(node, reach);
        if (nextReach === null) {
          prunedBranchesCount += 1;
          prunedNodesCount += measureMoveTree([node]).totalPlies;
          return;
        }
        const copy: ParsedMoveNode = { ...node, children: [] };
        to.push(copy);
        if (node.children.length > 0) stack.push({ from: node.children, to: copy.children, reach: nextReach });
      });
    }
    return result;
  };

  for (const chapter of study.chapters) {
    if (!selected.has(chapter.chapterIndex)) continue;
    const reason = chapterPruneReason(chapter, options);
    if (reason) {
      prunedChapters.push({ chapterIndex: chapter.chapterIndex, title: chapter.title, reason });
      prunedBranchesCount += chapter.rootNodes.length;
      prunedNodesCount += measureMoveTree(chapter.rootNodes).totalPlies;
      continue;
    }
    const rootNodes = pruneTree(chapter.rootNodes);
    const { totalPlies, maxDepthPly, branchCount } = measureMoveTree(rootNodes);
    chapters.push({ ...chapter, rootNodes, totalPlies, maxDepthPly, branchCount });
  }

  return { study: { ...study, chapters }, prunedBranchesCount, prunedNodesCount, prunedChapters };
}

/**
 * Positions where the opponent has a choice in the selected chapters: the ones `minReachProbability` needs
 * explorer data for. Load them (through the explorer queue) before building {@link PruneContext.explorer}.
 */
export function opponentChoicePositions(study: ParsedStudy, options: StudyImportOptions): NormalizedFen[] {
  const { study: kept } = pruneStudy(study, { ...options, minReachProbability: undefined });
  const fens = new Set<NormalizedFen>();
  const stack = kept.chapters.map((c) => c.rootNodes);
  while (stack.length > 0) {
    for (const node of stack.pop()!) {
      if (!isSideToMove(node.parentFen, options.repertoireSide)) fens.add(node.parentFen as NormalizedFen);
      stack.push(node.children);
    }
  }
  return [...fens];
}

/**
 * The side most chapters are shown from, or `null` if the PGN doesn't say (the parser then assumes White).
 * Chapters without moves don't count.
 */
export function studyOrientation(study: ParsedStudy): Side | null {
  const stated = study.chapters.filter(
    (c) => c.rootNodes.length > 0 && /\[\s*Orientation\s+"(?:white|black)"/i.test(c.rawPgn),
  );
  if (stated.length === 0) return null;
  const black = stated.filter((c) => c.orientation === 'black').length;
  return black * 2 > stated.length ? 'black' : 'white';
}

/**
 * Starting options for a study, following the CONTRACTS.md defaults, with these data-driven choices:
 * - chapters that look like intros or model games start unselected;
 * - so do chapters shown from the other side (often quizzes on how to beat this repertoire), unless the whole
 *   study is;
 * - custom start positions are included when most of the remaining chapters use one. Some studies (e.g. the
 *   Smith-Morra preset: 34 of 38 chapters) start every chapter from its key position, and would otherwise
 *   lose nearly everything.
 */
export function suggestImportOptions(
  study: ParsedStudy,
  target: { repertoireId: string; side: Side },
): StudyImportOptions {
  const theory = study.chapters.filter((c) => c.rootNodes.length > 0 && !c.likelyIntroOnly && !c.likelyModelGame);
  const ownSide = theory.filter((c) => c.orientation === target.side);
  const useful = ownSide.length > 0 ? ownSide : theory;
  const custom = useful.filter((c) => c.isCustomStartFen).length;
  return {
    targetRepertoireId: target.repertoireId,
    repertoireSide: target.side,
    selectedChapterIndices: useful.map((c) => c.chapterIndex),
    maxPlyDepth: 22,
    includeCustomStartFens: custom * 2 > useful.length,
    stripModelGames: true,
    conflictStrategy: 'ask',
  };
}
