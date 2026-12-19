/**
 * Merge a parsed study into a repertoire. Both entry points are pure: they return new objects and leave the
 * inputs alone. Saving the result (`saveRepertoire`) is the caller's job.
 *
 * What is guaranteed:
 * - A position the repertoire already has keeps its FSRS card object untouched.
 * - Existing comments and move marks win; study ones only fill gaps. Arrows and squares are combined.
 * - The same position reached by different move orders or chapters becomes one node with one card.
 *
 * Your side to move, in a position where the repertoire already has a move:
 * - the study's first choice is a different move -> {@link RepertoireConflict}, settled by its resolution;
 * - the study only mentions another move as a side variation -> left out (counted as pruned), unless the
 *   strategy is `overwrite_with_study` / `keep_both_as_sideline` or a conflict there was settled for the study.
 * In positions that are new to the repertoire, the study's first choice comes first and its alternatives follow.
 *
 * Unanswered conflicts under `ask` keep the existing move, both in the preview's numbers and on commit.
 *
 * `overwrite_with_study` never throws out a move that the study itself recommends in some chapter (the other
 * chapter may just use another move order): both stay. Only an explicit answer can do that.
 *
 * `use_incoming` replaces the existing move: it is recorded in `deletedEdges` (so sync doesn't restore it) and
 * positions only it led to are removed with their cards, exactly like deleting the move by hand.
 */
import { createEmptyCard } from 'ts-fsrs';
import type {
  BoardAnnotation,
  ParsedMoveNode,
  ParsedStudy,
  RepertoireConflict,
  Side,
  StudyImportOptions,
  StudyMergePreview,
} from '../../types/contracts';
import { normalizeFen, STANDARD_START_FEN } from '../pgnCompiler';
import { deletedEdgeKey, fromFsrsCard } from '../types';
import type { Color, NormalizedFen, Repertoire, RepertoireEdge, RepertoireNode } from '../types';
import { mergeAnnotations, mergeStoredAnnotations, toStoredAnnotations } from './annotations';
import { isSideToMove, pruneStudy } from './studyPruner';
import type { PruneContext, PrunedStudy } from './studyPruner';

export type ConflictResolution = NonNullable<RepertoireConflict['resolution']>;

/** Answers to conflicts: the conflict records with `resolution` filled in, or a map by {@link conflictKey}. */
export type ConflictResolutions = readonly RepertoireConflict[] | Readonly<Record<string, ConflictResolution>>;

export interface MergeContext extends PruneContext {
  /** Clock for new cards and edit times. Default: now. */
  now?: Date;
}

export interface StudyMergeResult {
  repertoire: Repertoire;
  /** The preview numbers for what was actually done; `conflicts` carry the resolution that was applied. */
  summary: StudyMergePreview;
  prunedChapters: PrunedStudy['prunedChapters'];
  /** Positions that got their first card in this merge, e.g. for "drill the new lines". */
  newTrainableNodes: RepertoireNode[];
  /** Reviewed cards that went away because `use_incoming` replaced the only move leading to them. */
  droppedReviewedCardsCount: number;
  /** Custom start positions that no move from the repertoire's root leads to. */
  disconnectedStartFens: NormalizedFen[];
}

/** Identifies a conflict: position plus the study's move. */
export function conflictKey(conflict: Pick<RepertoireConflict, 'fen' | 'incomingMoveUci'>): string {
  return `${conflict.fen}|${conflict.incomingMoveUci}`;
}

/** An empty repertoire to import a study into. */
export function createEmptyRepertoire(params: { id: string; name: string; side: Side; now?: Date }): Repertoire {
  const rootFen = normalizeFen(STANDARD_START_FEN);
  return {
    id: params.id,
    name: params.name,
    color: sideToColor(params.side),
    rootFen,
    nodes: { [rootFen]: { fen: rootFen, turn: 'w', edges: [] } } as Repertoire['nodes'],
    updatedAt: (params.now ?? new Date()).getTime(),
  };
}

function sideToColor(side: Side): Color {
  return side === 'black' ? 'b' : 'w';
}

/* -------------------------------------------------------------------------- */
/* Study -> graph                                                             */
/* -------------------------------------------------------------------------- */

interface IncomingMove {
  uci: string;
  san: string;
  nextFen: NormalizedFen;
  nags: number[];
  comment?: string;
  annotations: BoardAnnotation;
  /** First choice in at least one chapter or variation, as opposed to a side variation. */
  recommended: boolean;
  chapterTitle: string;
}

type IncomingGraph = Map<NormalizedFen, IncomingMove[]>;

/** All chapters as one graph keyed by position; each position's recommended moves come first. */
function buildIncomingGraph(study: ParsedStudy): { graph: IncomingGraph; roots: NormalizedFen[] } {
  const byFen = new Map<NormalizedFen, Map<string, IncomingMove>>();
  const roots = new Set<NormalizedFen>();

  const add = (node: ParsedMoveNode, recommended: boolean, chapterTitle: string) => {
    const fen = node.parentFen as NormalizedFen;
    const moves = byFen.get(fen) ?? new Map<string, IncomingMove>();
    byFen.set(fen, moves);
    const known = moves.get(node.uci);
    if (!known) {
      moves.set(node.uci, {
        uci: node.uci,
        san: node.san,
        nextFen: node.fen as NormalizedFen,
        nags: [...node.nags],
        ...(node.comment ? { comment: node.comment } : {}),
        annotations: node.annotations,
        recommended,
        chapterTitle,
      });
      return;
    }
    if (recommended && !known.recommended) {
      known.recommended = true;
      known.chapterTitle = chapterTitle;
    }
    if (known.nags.length === 0) known.nags = [...node.nags];
    if (node.comment && !known.comment?.includes(node.comment)) {
      known.comment = known.comment ? `${known.comment} | ${node.comment}` : node.comment;
    }
    known.annotations = mergeAnnotations(known.annotations, node.annotations);
  };

  for (const chapter of study.chapters) {
    if (chapter.rootNodes.length === 0) continue;
    roots.add(chapter.rootNodes[0]!.parentFen as NormalizedFen);
    // Breadth-first, so a chapter's main line is seen before the variations branching off it.
    let level = [chapter.rootNodes];
    while (level.length > 0) {
      const next: ParsedMoveNode[][] = [];
      for (const siblings of level) {
        siblings.forEach((node, index) => {
          add(node, index === 0, chapter.title);
          if (node.children.length > 0) next.push(node.children);
        });
      }
      level = next;
    }
  }

  const graph: IncomingGraph = new Map();
  for (const [fen, moves] of byFen) {
    const list = [...moves.values()];
    graph.set(fen, [...list.filter((m) => m.recommended), ...list.filter((m) => !m.recommended)]);
  }
  return { graph, roots: [...roots] };
}

/* -------------------------------------------------------------------------- */
/* Decisions                                                                  */
/* -------------------------------------------------------------------------- */

const STRATEGY_RESOLUTION: Record<StudyImportOptions['conflictStrategy'], ConflictResolution | undefined> = {
  ask: undefined,
  keep_existing: 'keep_existing',
  overwrite_with_study: 'use_incoming',
  keep_both_as_sideline: 'keep_both',
};

function resolutionLookup(resolutions: ConflictResolutions | undefined): (key: string) => ConflictResolution | undefined {
  if (!resolutions) return () => undefined;
  if (Array.isArray(resolutions)) {
    const byKey = new Map((resolutions as RepertoireConflict[]).map((c) => [conflictKey(c), c.resolution]));
    return (key) => byKey.get(key);
  }
  const record = resolutions as Record<string, ConflictResolution>;
  return (key) => (Object.hasOwn(record, key) ? record[key] : undefined);
}

interface PositionPlan {
  /** Study moves that go in (or merge into an existing edge), in order. */
  accepted: IncomingMove[];
  /** Accepted moves that take the place of the repertoire's current first move. */
  replacing: IncomingMove[];
  conflicts: RepertoireConflict[];
  /** Side variations left out because the repertoire already has a move here. */
  leftOut: number;
}

interface MergePlan {
  /** Positions reached by accepted moves, in breadth-first order. */
  positions: Map<NormalizedFen, PositionPlan>;
  conflicts: RepertoireConflict[];
  leftOut: number;
}

/** Walk the study from its start positions along accepted moves, deciding what happens in each position. */
function planMerge(
  existing: Repertoire,
  graph: IncomingGraph,
  roots: NormalizedFen[],
  options: StudyImportOptions,
  resolve: (key: string) => ConflictResolution | undefined,
): MergePlan {
  const strategy = STRATEGY_RESOLUTION[options.conflictStrategy];
  const positions = new Map<NormalizedFen, PositionPlan>();
  const conflicts: RepertoireConflict[] = [];
  let leftOut = 0;

  const queue = [...roots];
  const seen = new Set(queue);
  for (const fen of queue) {
    const plan = planPosition(fen);
    positions.set(fen, plan);
    conflicts.push(...plan.conflicts);
    leftOut += plan.leftOut;
    for (const move of plan.accepted) {
      if (seen.has(move.nextFen)) continue;
      seen.add(move.nextFen);
      queue.push(move.nextFen); // `for..of` picks up entries added while iterating
    }
  }
  return { positions, conflicts, leftOut };

  function planPosition(fen: NormalizedFen): PositionPlan {
    const incoming = graph.get(fen) ?? [];
    const edges = existing.nodes[fen]?.edges ?? [];
    const current = edges[0];
    if (!current || !isSideToMove(fen, options.repertoireSide)) {
      return { accepted: incoming, replacing: [], conflicts: [], leftOut: 0 };
    }

    const has = (move: IncomingMove) => edges.some((e) => e.uci === move.uci);
    const studyAgrees = incoming.some((m) => m.recommended && m.uci === current.uci);
    const fallback = strategy === 'use_incoming' && studyAgrees ? 'keep_both' : strategy;
    const found: RepertoireConflict[] = [];
    const resolved = new Map<string, ConflictResolution>();
    for (const move of incoming) {
      if (!move.recommended || has(move)) continue;
      const conflict: RepertoireConflict = {
        fen,
        repertoireSide: options.repertoireSide,
        existingMoveUci: current.uci,
        existingMoveSan: current.san,
        incomingMoveUci: move.uci,
        incomingMoveSan: move.san,
        ...(move.comment ? { incomingComment: move.comment } : {}),
        chapterTitle: move.chapterTitle,
      };
      const resolution = resolve(conflictKey(conflict)) ?? fallback;
      if (resolution) {
        conflict.resolution = resolution;
        resolved.set(move.uci, resolution);
      }
      found.push(conflict);
    }

    const takeSideVariations =
      strategy === 'use_incoming' ||
      strategy === 'keep_both' ||
      [...resolved.values()].some((r) => r !== 'keep_existing');
    const replacing = incoming.filter((m) => resolved.get(m.uci) === 'use_incoming');
    const accept = (move: IncomingMove) => {
      // The replaced move goes, even if the study mentions it as well.
      if (replacing.length > 0 && move.uci === current.uci) return false;
      if (has(move)) return true;
      return move.recommended ? (resolved.get(move.uci) ?? 'keep_existing') !== 'keep_existing' : takeSideVariations;
    };
    return {
      accepted: incoming.filter(accept),
      replacing,
      conflicts: found,
      leftOut: incoming.filter((m) => !m.recommended && !has(m) && !accept(m)).length,
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Applying                                                                   */
/* -------------------------------------------------------------------------- */

function reachable(nodes: Repertoire['nodes'], root: NormalizedFen): Set<NormalizedFen> {
  const queue = [root];
  const seen = new Set(queue);
  for (const fen of queue) {
    for (const edge of nodes[fen]?.edges ?? []) {
      if (seen.has(edge.nextFen)) continue;
      seen.add(edge.nextFen);
      queue.push(edge.nextFen);
    }
  }
  return seen;
}

function newEdge(move: IncomingMove, nowMs: number): RepertoireEdge {
  return {
    uci: move.uci,
    san: move.san,
    nextFen: move.nextFen,
    nags: [...move.nags],
    ...(move.comment ? { comment: move.comment } : {}),
    annotations: toStoredAnnotations(move.annotations),
    addedAt: nowMs,
  };
}

/** Fill what `edge` is missing from the study's version of the same move. */
function enrichEdge(edge: RepertoireEdge, move: IncomingMove, nowMs: number): RepertoireEdge {
  return {
    ...edge,
    ...(edge.nags.length === 0 ? { nags: [...move.nags] } : {}),
    ...(!edge.comment && move.comment ? { comment: move.comment, commentAt: nowMs } : {}),
    annotations: mergeStoredAnnotations(edge.annotations, toStoredAnnotations(move.annotations)),
  };
}

function runMerge(
  existing: Repertoire,
  study: ParsedStudy,
  options: StudyImportOptions,
  resolutions: ConflictResolutions | undefined,
  context: MergeContext,
): StudyMergeResult {
  if (existing.color !== sideToColor(options.repertoireSide)) {
    throw new Error(`"${existing.name}" is not a ${options.repertoireSide} repertoire`);
  }
  const now = context.now ?? new Date();
  const nowMs = now.getTime();
  const color = existing.color;
  const pruned = pruneStudy(study, options, context);
  const { graph, roots } = buildIncomingGraph(pruned.study);
  const plan = planMerge(existing, graph, roots, options, resolutionLookup(resolutions));

  const nodes = { ...existing.nodes };
  const deletedEdges: Record<string, number> = { ...existing.deletedEdges };
  let replacedAny = false;
  let newPositionsCount = 0;
  let transpositionMergesCount = 0;
  let preservedFsrsCardsCount = 0;
  const newTrainableNodes: RepertoireNode[] = [];

  const arrived = new Set<NormalizedFen>(roots);
  for (const [fen, { accepted, replacing }] of plan.positions) {
    const before = existing.nodes[fen];
    if (!before) newPositionsCount += 1;
    if (before?.card) preservedFsrsCardsCount += 1;

    const added: RepertoireEdge[] = [];
    const enriched = new Map<string, RepertoireEdge>();
    for (const move of accepted) {
      const edge = before?.edges.find((e) => e.uci === move.uci);
      if (edge) {
        enriched.set(move.uci, enrichEdge(edge, move, nowMs));
      } else {
        if (existing.nodes[move.nextFen] || arrived.has(move.nextFen)) transpositionMergesCount += 1;
        added.push(newEdge(move, nowMs));
      }
      arrived.add(move.nextFen);
    }

    let edges = [...(before?.edges ?? []).map((e) => enriched.get(e.uci) ?? e), ...added];
    if (replacing.length > 0) {
      const replaced = before!.edges[0]!;
      const isReplacing = (e: RepertoireEdge) => replacing.some((m) => m.uci === e.uci);
      edges = [
        ...edges.filter(isReplacing),
        ...edges.filter((e) => !isReplacing(e) && e.uci !== replaced.uci),
      ];
      deletedEdges[deletedEdgeKey(fen, replaced.uci)] = nowMs;
      replacedAny = true;
    }

    const node: RepertoireNode = {
      ...(before ?? { fen, turn: fen.split(' ')[1] === 'b' ? 'b' : 'w' }),
      edges,
      ...(replacing.length > 0 ? { edgeOrderAt: nowMs } : {}),
    };
    if (node.turn === color && edges.length > 0 && !node.card) {
      node.card = fromFsrsCard(createEmptyCard(now), { nodeFen: fen, repertoireId: existing.id });
      newTrainableNodes.push(node);
    }
    nodes[fen] = node;
  }

  let droppedReviewedCardsCount = 0;
  if (replacedAny) {
    const still = reachable(nodes, existing.rootFen);
    for (const fen of reachable(existing.nodes, existing.rootFen)) {
      if (still.has(fen) || plan.positions.has(fen)) continue;
      if ((nodes[fen]?.card?.reps ?? 0) > 0) droppedReviewedCardsCount += 1;
      delete nodes[fen];
    }
  }

  const connected = reachable(nodes, existing.rootFen);
  const repertoire: Repertoire = { ...existing, nodes, updatedAt: nowMs };
  if (Object.keys(deletedEdges).length > 0) repertoire.deletedEdges = deletedEdges;
  return {
    repertoire,
    summary: {
      studyId: study.studyId,
      newPositionsCount,
      transpositionMergesCount,
      prunedBranchesCount: pruned.prunedBranchesCount + plan.leftOut,
      preservedFsrsCardsCount,
      conflicts: plan.conflicts,
    },
    prunedChapters: pruned.prunedChapters,
    newTrainableNodes,
    droppedReviewedCardsCount,
    disconnectedStartFens: roots.filter((fen) => !connected.has(fen)),
  };
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Dry run. The numbers describe what {@link commitStudyMerge} would do with the same `resolutions`.
 *
 * Under `ask`, `conflicts` also lists conflicts that only come up *behind* a move you haven't accepted yet, so
 * every question can be answered in one go; an answer that turns out not to matter is ignored.
 */
export function previewStudyMerge(
  existingDag: Repertoire,
  parsedStudy: ParsedStudy,
  options: StudyImportOptions,
  context: MergeContext & { resolutions?: ConflictResolutions } = {},
): StudyMergePreview {
  const { summary } = runMerge(existingDag, parsedStudy, options, context.resolutions, context);
  if (options.conflictStrategy !== 'ask') return summary;

  const answered = resolutionLookup(context.resolutions);
  const { graph, roots } = buildIncomingGraph(pruneStudy(parsedStudy, options, context).study);
  const all = planMerge(existingDag, graph, roots, options, (key) => answered(key) ?? 'keep_both').conflicts;
  return {
    ...summary,
    conflicts: all.map(({ resolution: _assumed, ...conflict }) => {
      const resolution = answered(conflictKey(conflict));
      return resolution ? { ...conflict, resolution } : conflict;
    }),
  };
}

/** Merge for real (still pure: save `result.repertoire` yourself). */
export function commitStudyMerge(
  existingDag: Repertoire,
  parsedStudy: ParsedStudy,
  options: StudyImportOptions,
  resolutions?: ConflictResolutions,
  context: MergeContext = {},
): StudyMergeResult {
  const result = runMerge(existingDag, parsedStudy, options, resolutions, context);
  const conflicts = result.summary.conflicts.map((c) => ({ ...c, resolution: c.resolution ?? 'keep_existing' }));
  return { ...result, summary: { ...result.summary, conflicts } };
}
