import { createEmptyCard } from 'ts-fsrs';
import { normalizeFen, STANDARD_START_FEN } from '../../core/pgnCompiler';
import { fromFsrsCard } from '../../core/types';
import type {
  Color,
  NormalizedFen,
  Repertoire,
  RepertoireEdge,
  RepertoireNode,
  VenomConfig,
} from '../../core/types';

export const LICHESS_RATING_BRACKETS = [1600, 1800, 2000, 2200, 2500] as const;
export const LICHESS_SPEEDS = ['bullet', 'blitz', 'rapid', 'classical'] as const;

export type LichessSpeed = (typeof LICHESS_SPEEDS)[number];
export type StylePreset = VenomConfig['style'];

export interface OpeningPreset {
  id: string;
  label: string;
  fen: string;
  suggestedColor: Color;
}

export const OPENING_PRESETS: readonly OpeningPreset[] = [
  {
    id: 'standard',
    label: 'Starting Position',
    fen: normalizeFen(STANDARD_START_FEN),
    suggestedColor: 'w',
  },
  {
    id: 'e4',
    label: 'King’s Pawn (1. e4)',
    fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -',
    suggestedColor: 'b',
  },
  {
    id: 'sicilian',
    label: 'Sicilian Defense (1. e4 c5)',
    fen: 'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -',
    suggestedColor: 'w',
  },
  {
    id: 'french',
    label: 'French Defense (1. e4 e6)',
    fen: 'rnbqkbnr/pppp1ppp/4p3/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -',
    suggestedColor: 'w',
  },
  {
    id: 'caro-kann',
    label: 'Caro-Kann Defense (1. e4 c6)',
    fen: 'rnbqkbnr/pp1ppppp/2p5/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -',
    suggestedColor: 'w',
  },
  {
    id: 'queens-gambit',
    label: 'Queen’s Gambit (1. d4 d5 2. c4)',
    fen: 'rnbqkbnr/ppp1pppp/8/3p4/2PP4/8/PP2PPPP/RNBQKBNR b KQkq -',
    suggestedColor: 'b',
  },
];

export const STYLE_PRESET_META: Record<StylePreset, { label: string; description: string }> = {
  solid: {
    label: 'Solid',
    description: 'High non-loss rate & dependable mainlines.',
  },
  sharp: {
    label: 'Sharp',
    description: 'Favors decisive, unbalanced positions.',
  },
  venomous: {
    label: 'Venomous',
    description: 'Targets practical surprise traps with high win rates.',
  },
};

export const DEFAULT_VENOM_CONFIG: VenomConfig = {
  ratings: [1800, 2000],
  speeds: ['blitz', 'rapid'],
  style: 'venomous',
  minOpponentFreq: 0.05,
  minSurpriseFreq: 0.015,
  maxSurpriseFreq: 0.15,
  maxEvalDropCp: 35,
  maxDepthPlies: 6,
};

export function cloneEdge(edge: RepertoireEdge): RepertoireEdge {
  return {
    ...edge,
    nags: [...edge.nags],
    annotations: {
      arrows: edge.annotations.arrows.map((a) => ({ ...a })),
      circles: edge.annotations.circles.map((c) => ({ ...c })),
    },
  };
}

export function cloneRepertoire(rep: Repertoire): Repertoire {
  const nodes: Record<NormalizedFen, RepertoireNode> = {};
  for (const [k, node] of Object.entries(rep.nodes)) {
    nodes[k as NormalizedFen] = {
      ...node,
      edges: node.edges.map(cloneEdge),
      card: node.card ? { ...node.card } : undefined,
    };
  }
  return { ...rep, nodes };
}

export function createEmptyRepertoire(
  name: string,
  color: Color,
  rootFen: NormalizedFen,
  nowDate: Date,
  existingId?: string,
): Repertoire {
  const turn: Color = rootFen.split(' ')[1] === 'b' ? 'b' : 'w';
  return {
    id: existingId ?? globalThis.crypto.randomUUID(),
    name,
    color,
    rootFen,
    nodes: {
      [rootFen]: { fen: rootFen, turn, edges: [] },
    } as Record<NormalizedFen, RepertoireNode>,
    updatedAt: nowDate.getTime(),
  };
}

export function ensureNodeOnRepertoire(rep: Repertoire, fen: NormalizedFen): RepertoireNode {
  let node = rep.nodes[fen];
  if (!node) {
    node = { fen, turn: fen.split(' ')[1] === 'b' ? 'b' : 'w', edges: [] };
    rep.nodes[fen] = node;
  }
  return node;
}

export function upsertEdgeOnNode(node: RepertoireNode, edge: RepertoireEdge): void {
  const existingIdx = node.edges.findIndex((e) => e.uci === edge.uci);
  const cloned = cloneEdge(edge);
  if (existingIdx >= 0) node.edges[existingIdx] = cloned;
  else node.edges.push(cloned);
}

export function finalizeRepertoireCards(rep: Repertoire, nowDate: Date): void {
  for (const node of Object.values(rep.nodes)) {
    if (node.turn === rep.color && node.edges.length > 0 && !node.card) {
      node.card = fromFsrsCard(createEmptyCard(nowDate), {
        nodeFen: node.fen,
        repertoireId: rep.id,
      });
    }
  }
  rep.updatedAt = nowDate.getTime();
}

export function mergeRepertoires(base: Repertoire | undefined, incoming: Repertoire): Repertoire {
  if (!base) return cloneRepertoire(incoming);
  const merged = cloneRepertoire(base);
  merged.name = incoming.name || merged.name;
  merged.updatedAt = Math.max(merged.updatedAt, incoming.updatedAt);

  for (const [fenKey, incNode] of Object.entries(incoming.nodes)) {
    const fen = fenKey as NormalizedFen;
    const existing = merged.nodes[fen];
    if (!existing) {
      merged.nodes[fen] = {
        ...incNode,
        edges: incNode.edges.map(cloneEdge),
        card: incNode.card ? { ...incNode.card } : undefined,
      };
      continue;
    }
    for (const edge of incNode.edges) {
      if (!existing.edges.some((e) => e.uci === edge.uci)) {
        existing.edges.push(cloneEdge(edge));
      }
    }
    if (!existing.card && incNode.card) {
      existing.card = { ...incNode.card };
    }
  }
  return merged;
}
