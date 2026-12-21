import { State } from 'ts-fsrs';
import { dueNodes } from '../../core/drillEngine';
import { parseComment } from '../../core/pgnCompiler';
import type {
  ArrowBrush,
  BoardAnnotation,
  Color,
  FSRSCardState,
  NormalizedFen,
  Repertoire,
  RepertoireEdge,
  RepertoireNode,
} from '../../core/types';

export const NAG_SUFFIX: Record<number, string> = {
  1: '!',
  2: '?',
  3: '!!',
  4: '??',
  5: '!?',
  6: '?!',
};

export const LETTER_BY_BRUSH: Record<ArrowBrush, string> = {
  green: 'G',
  red: 'R',
  blue: 'B',
  yellow: 'Y',
};

export const BRUSH_OPTIONS: readonly { value: ArrowBrush; letter: string; label: string }[] = [
  { value: 'green', letter: 'G', label: 'Green' },
  { value: 'red', letter: 'R', label: 'Red' },
  { value: 'blue', letter: 'B', label: 'Blue' },
  { value: 'yellow', letter: 'Y', label: 'Yellow' },
];

export interface FsrsStatusInfo {
  label: 'New' | 'Learning' | 'Review';
  isDue: boolean;
  isLapsed: boolean;
  lapses: number;
  stabilityDays: number;
}

export interface TreeRow {
  key: string;
  parentFen: NormalizedFen;
  edge: RepertoireEdge;
  targetNode: RepertoireNode | undefined;
  ply: number;
  moveLabel: string;
  isMainLine: boolean;
  incomingCount: number;
  isTransposition: boolean;
  isTranspositionRef: boolean;
  isCycleRef: boolean;
  children: TreeRow[];
}

/** Count incoming edges `(parentNode, edge)` per target `NormalizedFen` across the entire repertoire. */
export function computeIncomingEdgeCounts(repertoire: Repertoire): Map<NormalizedFen, number> {
  const counts = new Map<NormalizedFen, number>();
  for (const node of Object.values(repertoire.nodes)) {
    for (const edge of node.edges) {
      counts.set(edge.nextFen, (counts.get(edge.nextFen) ?? 0) + 1);
    }
  }
  return counts;
}

/** Derive FSRS display status (`New`, `Learning`, `Review`, `Due`, `Lapsed`, stability days). */
export function getFsrsStatus(card: FSRSCardState | undefined, nowDate: Date): FsrsStatusInfo | null {
  if (!card) return null;
  const dueMs = new Date(card.due).getTime();
  const isDue = !Number.isNaN(dueMs) && dueMs <= nowDate.getTime() && card.state !== State.New;
  const isLapsed = card.lapses > 0 || card.state === State.Relearning;
  const label: FsrsStatusInfo['label'] =
    card.state === State.New
      ? 'New'
      : card.state === State.Learning || card.state === State.Relearning
        ? 'Learning'
        : 'Review';

  return {
    label,
    isDue,
    isLapsed,
    lapses: card.lapses,
    stabilityDays: card.stability,
  };
}

/** Collect all trainable nodes (`turn === repertoire.color && edges.length > 0`) reachable from `startFen`. */
export function collectSubtreeTrainableNodes(
  repertoire: Repertoire,
  startFen: NormalizedFen,
): RepertoireNode[] {
  const result: RepertoireNode[] = [];
  const visited = new Set<NormalizedFen>();
  const queue: NormalizedFen[] = [startFen];

  while (queue.length > 0) {
    const fen = queue.shift()!;
    if (visited.has(fen)) continue;
    visited.add(fen);

    const node = repertoire.nodes[fen];
    if (!node) continue;

    if (node.turn === repertoire.color && node.edges.length > 0) {
      result.push(node);
    }
    for (const edge of node.edges) {
      if (!visited.has(edge.nextFen)) {
        queue.push(edge.nextFen);
      }
    }
  }
  return result;
}

function formatMoveLabel(turn: Color, ply: number, san: string, nags: number[], rootBlackToMove: boolean): string {
  const moveNo = Math.floor((ply + (rootBlackToMove ? 1 : 0)) / 2) + 1;
  const prefix = turn === 'w' ? `${moveNo}.` : `${moveNo}...`;
  const suffix = nags.map((n) => NAG_SUFFIX[n] ?? '').join('');
  return `${prefix} ${san}${suffix}`;
}

/** Build a cycle-safe, transposition-aware tree view model from the repertoire DAG. */
export function buildTreeModel(repertoire: Repertoire): {
  rows: TreeRow[];
  incomingCounts: Map<NormalizedFen, number>;
  collapsibleKeys: string[];
} {
  const incomingCounts = computeIncomingEdgeCounts(repertoire);
  const rootBlackToMove = repertoire.rootFen.split(' ')[1] === 'b';
  const expandedInDfs = new Set<NormalizedFen>([repertoire.rootFen]);
  const collapsibleKeys: string[] = [];

  const expandFrom = (
    parentFen: NormalizedFen,
    ply: number,
    ancestors: Set<NormalizedFen>,
  ): TreeRow[] => {
    const parentNode = repertoire.nodes[parentFen];
    if (!parentNode || parentNode.edges.length === 0) return [];

    return parentNode.edges.map((edge, index) => {
      const targetFen = edge.nextFen;
      const targetNode = repertoire.nodes[targetFen];
      const incomingCount = incomingCounts.get(targetFen) ?? 0;
      const isTransposition = incomingCount > 1;
      const isCycleRef = ancestors.has(targetFen);
      const alreadyExpandedElsewhere = !isCycleRef && expandedInDfs.has(targetFen);
      const isTranspositionRef = alreadyExpandedElsewhere;

      const key = `${parentFen}::${edge.uci}::${ply}`;
      let children: TreeRow[] = [];

      if (!isCycleRef && !alreadyExpandedElsewhere && targetNode && targetNode.edges.length > 0) {
        expandedInDfs.add(targetFen);
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(targetFen);
        children = expandFrom(targetFen, ply + 1, nextAncestors);
        if (children.length > 0) {
          collapsibleKeys.push(key);
        }
      }

      return {
        key,
        parentFen,
        edge,
        targetNode,
        ply,
        moveLabel: formatMoveLabel(parentNode.turn, ply, edge.san, edge.nags, rootBlackToMove),
        isMainLine: index === 0,
        incomingCount,
        isTransposition,
        isTranspositionRef,
        isCycleRef,
        children,
      };
    });
  };

  const rows = expandFrom(repertoire.rootFen, 0, new Set([repertoire.rootFen]));
  return { rows, incomingCounts, collapsibleKeys };
}

export function formatAnnotationsToTags(annotations: BoardAnnotation): { cal: string; csl: string } {
  const cal = annotations.arrows
    .map((a) => `${LETTER_BY_BRUSH[a.brush]}${a.orig}${a.dest}`)
    .join(', ');
  const csl = annotations.circles
    .map((c) => `${LETTER_BY_BRUSH[(c.brush as ArrowBrush) in LETTER_BY_BRUSH ? (c.brush as ArrowBrush) : 'green']}${c.square}`)
    .join(', ');
  return { cal, csl };
}

export function updateRepertoireEdgeAnnotation(
  repertoire: Repertoire,
  parentFen: NormalizedFen,
  uci: string,
  rawComment: string,
  calInput: string,
  cslInput: string,
): Repertoire {
  const combined = [
    rawComment.trim(),
    calInput.trim() ? `[%cal ${calInput.trim()}]` : '',
    cslInput.trim() ? `[%csl ${cslInput.trim()}]` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const parsed = parseComment(combined);
  const nextComment = parsed.text ? parsed.text : undefined;

  const nextNodes: Record<NormalizedFen, RepertoireNode> = { ...repertoire.nodes };
  const parent = nextNodes[parentFen];
  if (!parent) return repertoire;

  nextNodes[parentFen] = {
    ...parent,
    edges: parent.edges.map((e) =>
      e.uci === uci
        ? {
            ...e,
            nags: [...e.nags],
            comment: nextComment,
            annotations: {
              arrows: parsed.annotations.arrows.map((a) => ({ ...a })),
              circles: parsed.annotations.circles.map((c) => ({ ...c })),
            },
          }
        : e,
    ),
  };

  return {
    ...repertoire,
    nodes: nextNodes,
    updatedAt: Date.now(),
  };
}

export function mergeImportedIntoRepertoire(current: Repertoire, imported: Repertoire): Repertoire {
  const nextNodes: Record<NormalizedFen, RepertoireNode> = {};
  for (const [k, node] of Object.entries(current.nodes)) {
    nextNodes[k as NormalizedFen] = {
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

  for (const [k, incNode] of Object.entries(imported.nodes)) {
    const fen = k as NormalizedFen;
    const existing = nextNodes[fen];
    const copiedCard =
      incNode.card && incNode.turn === current.color
        ? { ...incNode.card, repertoireId: current.id }
        : undefined;
    if (!existing) {
      const copiedEdges = incNode.edges.map((e) => ({
        ...e,
        nags: [...e.nags],
        annotations: {
          arrows: [...e.annotations.arrows],
          circles: [...e.annotations.circles],
        },
      }));
      nextNodes[fen] = {
        ...incNode,
        edges: copiedEdges,
        card: copiedEdges.length > 0 ? copiedCard : undefined,
      };
      continue;
    }

    for (const edge of incNode.edges) {
      if (!existing.edges.some((e) => e.uci === edge.uci)) {
        existing.edges.push({
          ...edge,
          nags: [...edge.nags],
          annotations: {
            arrows: [...edge.annotations.arrows],
            circles: [...edge.annotations.circles],
          },
        });
      }
    }
    if (!existing.card && copiedCard && existing.edges.length > 0) {
      existing.card = copiedCard;
    }
  }

  return {
    ...current,
    nodes: nextNodes,
    updatedAt: Date.now(),
  };
}

/** Counts for the tree header. "Due" means the same as everywhere in the app: what a drill would ask now. */
export function summarizeFsrsCounts(repertoire: Repertoire, nowDate: Date) {
  let newCount = 0;
  let learningCount = 0;
  let lapsedCount = 0;

  for (const node of Object.values(repertoire.nodes)) {
    const status = getFsrsStatus(node.card, nowDate);
    if (!status) continue;
    if (status.label === 'New') newCount += 1;
    if (status.label === 'Learning') learningCount += 1;
    if (status.isLapsed) lapsedCount += 1;
  }

  return { newCount, learningCount, dueCount: dueNodes(repertoire, nowDate).length, lapsedCount };
}

/* -------------------------------------------------------------------------- */
/* Mode A (Context View) & Mode B (Compact Study Notation) Helpers            */
/* -------------------------------------------------------------------------- */

export interface BreadcrumbStep {
  ply: number;
  moveLabel: string;
  edge: RepertoireEdge;
  parentFen: NormalizedFen;
  targetFen: NormalizedFen;
  isTransposition: boolean;
  incomingCount: number;
}

/** A move, or a bracket around a variation inside the sideline. */
export type SidelineToken = TreeRow | '(' | ')';

export interface StudySidelineBlock {
  key: string;
  rootRow: TreeRow;
  /** All moves, in the order of `tokens`. */
  moves: TreeRow[];
  /** The sideline in PGN order, without its outer brackets. */
  tokens: SidelineToken[];
}

export interface StudyTurnPair {
  moveNumber: number;
  white?: TreeRow;
  black?: TreeRow;
  whiteSidelines: StudySidelineBlock[];
  blackSidelines: StudySidelineBlock[];
}

/**
 * Find the shortest mainline-preferred path from `repertoire.rootFen` to `targetFen`.
 */
export function findBreadcrumbPath(
  repertoire: Repertoire,
  targetFen: NormalizedFen,
  incomingCounts: Map<NormalizedFen, number> = computeIncomingEdgeCounts(repertoire),
): BreadcrumbStep[] {
  if (targetFen === repertoire.rootFen || !repertoire.nodes[targetFen]) {
    return [];
  }

  const rootBlackToMove = repertoire.rootFen.split(' ')[1] === 'b';
  const visited = new Set<NormalizedFen>([repertoire.rootFen]);
  const queue: Array<{ fen: NormalizedFen; ply: number; steps: BreadcrumbStep[] }> = [
    { fen: repertoire.rootFen, ply: 0, steps: [] },
  ];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const node = repertoire.nodes[current.fen];
    if (!node) continue;

    for (const edge of node.edges) {
      const incomingCount = incomingCounts.get(edge.nextFen) ?? 0;
      const step: BreadcrumbStep = {
        ply: current.ply,
        moveLabel: formatMoveLabel(node.turn, current.ply, edge.san, edge.nags, rootBlackToMove),
        edge,
        parentFen: current.fen,
        targetFen: edge.nextFen,
        isTransposition: incomingCount > 1,
        incomingCount,
      };
      const nextSteps = [...current.steps, step];
      if (edge.nextFen === targetFen) {
        return nextSteps;
      }
      if (!visited.has(edge.nextFen)) {
        visited.add(edge.nextFen);
        queue.push({ fen: edge.nextFen, ply: current.ply + 1, steps: nextSteps });
      }
    }
  }

  return [];
}

/**
 * Build immediate outgoing candidate moves from `focusFen` plus up to `maxLookaheadPlies`
 * (default 3) of lookahead for Mode A ("Active Branch / Context View").
 */
export function buildContextLookahead(
  repertoire: Repertoire,
  focusFen: NormalizedFen,
  incomingCounts: Map<NormalizedFen, number> = computeIncomingEdgeCounts(repertoire),
  maxLookaheadPlies = 3,
): {
  breadcrumbs: BreadcrumbStep[];
  candidates: TreeRow[];
  collapsibleKeys: string[];
} {
  const safeFocus = repertoire.nodes[focusFen] ? focusFen : repertoire.rootFen;
  const breadcrumbs = findBreadcrumbPath(repertoire, safeFocus, incomingCounts);
  const basePly = breadcrumbs.length;
  const rootBlackToMove = repertoire.rootFen.split(' ')[1] === 'b';
  const collapsibleKeys: string[] = [];
  const ancestorFens = new Set<NormalizedFen>([
    repertoire.rootFen,
    ...breadcrumbs.map((b) => b.targetFen),
  ]);

  const expandContext = (
    parentFen: NormalizedFen,
    ply: number,
    remainingPlies: number,
    ancestors: Set<NormalizedFen>,
  ): TreeRow[] => {
    const parentNode = repertoire.nodes[parentFen];
    if (!parentNode || parentNode.edges.length === 0) return [];

    return parentNode.edges.map((edge, index) => {
      const targetFen = edge.nextFen;
      const targetNode = repertoire.nodes[targetFen];
      const incomingCount = incomingCounts.get(targetFen) ?? 0;
      const isCycleRef = ancestors.has(targetFen);
      const key = `${parentFen}::${edge.uci}::${ply}`;

      let children: TreeRow[] = [];
      if (!isCycleRef && remainingPlies > 0 && targetNode && targetNode.edges.length > 0) {
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(targetFen);
        children = expandContext(targetFen, ply + 1, remainingPlies - 1, nextAncestors);
        if (children.length > 0) {
          collapsibleKeys.push(key);
        }
      }

      return {
        key,
        parentFen,
        edge,
        targetNode,
        ply,
        moveLabel: formatMoveLabel(parentNode.turn, ply, edge.san, edge.nags, rootBlackToMove),
        isMainLine: index === 0,
        incomingCount,
        isTransposition: incomingCount > 1,
        isTranspositionRef: false,
        isCycleRef,
        children,
      };
    });
  };

  const candidates = expandContext(safeFocus, basePly, maxLookaheadPlies, ancestorFens);
  return { breadcrumbs, candidates, collapsibleKeys };
}

/** Collect all transposed `TreeRow` occurrences in the full tree model. */
export function findTranspositionRows(rows: TreeRow[]): TreeRow[] {
  const result: TreeRow[] = [];
  const walk = (list: TreeRow[]) => {
    for (const row of list) {
      if (row.isTransposition) result.push(row);
      if (row.children.length > 0) walk(row.children);
    }
  };
  walk(rows);
  return result;
}

/** PGN order: a variation stands in brackets right after the move it replaces, then the line goes on. */
function sidelineTokens(row: TreeRow): SidelineToken[] {
  const tokens: SidelineToken[] = [row];
  for (let siblings = row.children; siblings.length > 0; siblings = siblings[0]!.children) {
    const [main, ...alternatives] = siblings as [TreeRow, ...TreeRow[]];
    tokens.push(main);
    for (const alternative of alternatives) tokens.push('(', ...sidelineTokens(alternative), ')');
  }
  return tokens;
}

/** The first `count` moves of a sideline, with every bracket that is opened also closed. */
export function previewSideline(tokens: SidelineToken[], count: number): SidelineToken[] {
  const preview: SidelineToken[] = [];
  let moves = 0;
  let open = 0;
  for (const token of tokens) {
    if (token === '(') {
      if (moves === count) break;
      open += 1;
    } else if (token === ')') {
      open -= 1;
    } else if (moves === count) {
      break;
    } else {
      moves += 1;
    }
    preview.push(token);
  }
  return [...preview, ...Array.from({ length: open }, () => ')' as const)];
}

function moveNumberFromLabel(label: string, fallbackPly: number, rootBlackToMove: boolean): number {
  const match = /^(\d+)/.exec(label);
  if (match?.[1]) return Number(match[1]);
  return Math.floor((fallbackPly + (rootBlackToMove ? 1 : 0)) / 2) + 1;
}

/**
 * Group the mainline spine into compact 2-column `(moveNumber, white, black)` table rows
 * while extracting sideline branches into inline `StudySidelineBlock` lists.
 */
export function buildStudyTablePairs(rows: TreeRow[], rootBlackToMove = false): StudyTurnPair[] {
  const pairs: StudyTurnPair[] = [];
  let siblings = rows;

  while (siblings.length > 0) {
    const mainRow = siblings[0]!;
    const sidelines: StudySidelineBlock[] = siblings.slice(1).map((alt) => {
      const tokens = sidelineTokens(alt);
      return { key: alt.key, rootRow: alt, tokens, moves: tokens.filter((t): t is TreeRow => typeof t !== 'string') };
    });

    const isBlack = mainRow.moveLabel.includes('...');
    const moveNumber = moveNumberFromLabel(mainRow.moveLabel, mainRow.ply, rootBlackToMove);
    const lastPair = pairs[pairs.length - 1];

    if (!isBlack) {
      pairs.push({
        moveNumber,
        white: mainRow,
        black: undefined,
        whiteSidelines: sidelines,
        blackSidelines: [],
      });
    } else if (lastPair && lastPair.moveNumber === moveNumber && !lastPair.black) {
      lastPair.black = mainRow;
      lastPair.blackSidelines.push(...sidelines);
    } else {
      pairs.push({
        moveNumber,
        white: undefined,
        black: mainRow,
        whiteSidelines: [],
        blackSidelines: sidelines,
      });
    }

    siblings = mainRow.children;
  }

  return pairs;
}
