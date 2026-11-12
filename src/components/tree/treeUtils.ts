import { State } from 'ts-fsrs';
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
    if (!existing) {
      nextNodes[fen] = {
        ...incNode,
        edges: incNode.edges.map((e) => ({
          ...e,
          nags: [...e.nags],
          annotations: {
            arrows: [...e.annotations.arrows],
            circles: [...e.annotations.circles],
          },
        })),
        card: incNode.card ? { ...incNode.card } : undefined,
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
    if (!existing.card && incNode.card) {
      existing.card = { ...incNode.card };
    }
  }

  return {
    ...current,
    nodes: nextNodes,
    updatedAt: Date.now(),
  };
}

export function summarizeFsrsCounts(repertoire: Repertoire, nowDate: Date) {
  let newCount = 0;
  let learningCount = 0;
  let dueCount = 0;
  let lapsedCount = 0;

  for (const node of Object.values(repertoire.nodes)) {
    const status = getFsrsStatus(node.card, nowDate);
    if (!status) continue;
    if (status.label === 'New') newCount += 1;
    if (status.label === 'Learning') learningCount += 1;
    if (status.isDue) dueCount += 1;
    if (status.isLapsed) lapsedCount += 1;
  }

  return { newCount, learningCount, dueCount, lapsedCount };
}
