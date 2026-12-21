/**
 * Pure repertoire editing operations used by the tree and the Sandbox board:
 * create a blank repertoire, add a played line, promote a sideline to main line,
 * and delete a move branch (pruning positions that become unreachable).
 *
 * Every function returns a new `Repertoire` (inputs are never mutated) with a fresh `updatedAt`.
 */
import { Chess } from 'chess.js';
import { createEmptyCard } from 'ts-fsrs';
import { deletedEdgeKey, fromFsrsCard, toNormalizedFen } from '../../core/types';
import type { Color, NormalizedFen, Repertoire, RepertoireEdge, RepertoireNode } from '../../core/types';

export const STANDARD_START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function turnOfFen(fen: string): Color {
  return fen.trim().split(/\s+/)[1] === 'b' ? 'b' : 'w';
}

function toFullFen(fen: string): string {
  const fields = fen.trim().split(/\s+/);
  return fields.length >= 6 ? fields.slice(0, 6).join(' ') : `${fields.slice(0, 4).join(' ')} 0 1`;
}

/** Shallow-copy the node map and the one node about to change (copy-on-write). */
function cloneNodes(rep: Repertoire): Record<NormalizedFen, RepertoireNode> {
  return { ...rep.nodes };
}

/** A new, empty repertoire rooted at the standard starting position. */
export function createBlankRepertoire(
  name: string,
  color: Color,
  opts: { id?: string; now?: Date } = {},
): Repertoire {
  const rootFen = toNormalizedFen(STANDARD_START_FEN);
  return {
    id: opts.id ?? globalThis.crypto.randomUUID(),
    name: name.trim() || (color === 'w' ? 'New White Repertoire' : 'New Black Repertoire'),
    color,
    rootFen,
    nodes: { [rootFen]: { fen: rootFen, turn: 'w', edges: [] } } as Record<NormalizedFen, RepertoireNode>,
    updatedAt: (opts.now ?? new Date()).getTime(),
  };
}

export interface AddLineResult {
  repertoire: Repertoire;
  /** Number of new moves (edges) added; `0` when the whole line was already in the repertoire. */
  addedMoves: number;
  /** SAN of every move in the line, in order. */
  sanLine: string[];
  /** Why nothing could be added, when `addedMoves === 0` for a reason other than "already there". */
  error?: string;
}

/**
 * Add a line of UCI moves, played from `startFen`, to the repertoire. The start position must already be a
 * position in the repertoire. Moves that already exist are followed; new moves are appended as alternatives
 * (sidelines) so existing main lines keep their order. New trainable positions (the repertoire owner to move,
 * with at least one move) get a fresh FSRS card.
 */
export function addLineToRepertoire(
  repertoire: Repertoire,
  startFen: string,
  ucis: readonly string[],
  now: Date = new Date(),
): AddLineResult {
  const startKey = toNormalizedFen(startFen);
  if (!repertoire.nodes[startKey]) {
    return {
      repertoire,
      addedMoves: 0,
      sanLine: [],
      error: 'This start position is not in the repertoire. Start from a position in the tree.',
    };
  }

  const nodes = cloneNodes(repertoire);
  const touched = new Set<NormalizedFen>();
  const chess = new Chess(toFullFen(startFen));
  const sanLine: string[] = [];
  let addedMoves = 0;
  let curKey = startKey;

  for (const uci of ucis) {
    let move;
    try {
      move = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci.slice(4, 5) || undefined });
    } catch {
      break; // illegal move: keep what was valid so far
    }
    const nextKey = toNormalizedFen(chess.fen());
    sanLine.push(move.san);

    const parent = nodes[curKey]!;
    if (!parent.edges.some((e) => e.uci === uci)) {
      const edge: RepertoireEdge = {
        uci,
        san: move.san,
        nextFen: nextKey,
        nags: [],
        annotations: { arrows: [], circles: [] },
      };
      nodes[curKey] = { ...parent, edges: [...parent.edges, edge] };
      touched.add(curKey);
      addedMoves += 1;
    }
    if (!nodes[nextKey]) {
      nodes[nextKey] = { fen: nextKey, turn: turnOfFen(nextKey), edges: [] };
    }
    curKey = nextKey;
  }

  if (addedMoves === 0) return { repertoire, addedMoves: 0, sanLine };

  for (const fen of touched) {
    const node = nodes[fen]!;
    if (node.turn === repertoire.color && node.edges.length > 0 && !node.card) {
      nodes[fen] = { ...node, card: fromFsrsCard(createEmptyCard(now), { nodeFen: fen, repertoireId: repertoire.id }) };
    }
  }

  return {
    repertoire: { ...repertoire, nodes, updatedAt: now.getTime() },
    addedMoves,
    sanLine,
  };
}

/** Make the edge `uci` the first (main line) move of its position. */
export function promoteEdge(repertoire: Repertoire, parentFen: NormalizedFen, uci: string): Repertoire {
  const parent = repertoire.nodes[parentFen];
  const idx = parent?.edges.findIndex((e) => e.uci === uci) ?? -1;
  if (!parent || idx <= 0) return repertoire;
  const edges = [...parent.edges];
  const [edge] = edges.splice(idx, 1);
  edges.unshift(edge!);
  const now = Date.now();
  return {
    ...repertoire,
    // edgeOrderAt lets sync keep this order over an older copy's order.
    nodes: { ...repertoire.nodes, [parentFen]: { ...parent, edges, edgeOrderAt: now } },
    updatedAt: now,
  };
}

/** Positions reachable from any of the given starting FENs. */
function reachableFrom(repertoire: Repertoire, starts: Iterable<NormalizedFen>): Set<NormalizedFen> {
  const seen = new Set<NormalizedFen>();
  const queue: NormalizedFen[] = [];
  for (const s of starts) {
    if (!seen.has(s)) {
      seen.add(s);
      queue.push(s);
    }
  }
  while (queue.length > 0) {
    const fen = queue.shift()!;
    for (const edge of repertoire.nodes[fen]?.edges ?? []) {
      if (!seen.has(edge.nextFen)) {
        seen.add(edge.nextFen);
        queue.push(edge.nextFen);
      }
    }
  }
  return seen;
}

/** Positions reachable from the root. */
export function reachableFens(repertoire: Repertoire): Set<NormalizedFen> {
  return reachableFrom(repertoire, [repertoire.rootFen]);
}

export interface DeleteEdgeResult {
  repertoire: Repertoire;
  /** Positions removed because nothing else in the repertoire leads to them any more. */
  removedPositions: number;
}

/**
 * Delete the move `uci` from `parentFen`, then remove every position that became unreachable as a result
 * of deleting this edge. Positions still reached by a transposition — as well as pre-existing disconnected
 * custom-FEN study chapters — are preserved.
 */
export function deleteEdge(repertoire: Repertoire, parentFen: NormalizedFen, uci: string): DeleteEdgeResult {
  const parent = repertoire.nodes[parentFen];
  const targetEdge = parent?.edges.find((e) => e.uci === uci);
  if (!parent || !targetEdge) return { repertoire, removedPositions: 0 };

  const wasReachable = reachableFens(repertoire);
  const nodes = cloneNodes(repertoire);
  const edges = parent.edges.filter((e) => e.uci !== uci);
  const nextParent: RepertoireNode = { ...parent, edges };
  // A position the user no longer has any move for is not trainable: drop its card.
  if (edges.length === 0) delete nextParent.card;
  nodes[parentFen] = nextParent;

  const deletedAt = Date.now();
  // Remember every move that goes away, so syncing with another device doesn't bring it back.
  const deletedEdges = { ...repertoire.deletedEdges, [deletedEdgeKey(parentFen, uci)]: deletedAt };
  const draft: Repertoire = { ...repertoire, nodes };

  let lost: Set<NormalizedFen>;
  if (wasReachable.has(parentFen)) {
    const stillReachable = reachableFens(draft);
    lost = new Set<NormalizedFen>();
    for (const fen of wasReachable) {
      if (!stillReachable.has(fen) && nodes[fen]) lost.add(fen);
    }
  } else {
    // Editing inside a disconnected custom-FEN chapter: only prune descendants of the removed edge
    // that are not reachable from any outside anchor (including rootFen and parentFen).
    const sub = reachableFrom(repertoire, [targetEdge.nextFen]);
    const anchors = (Object.keys(nodes) as NormalizedFen[]).filter(
      (f) => !sub.has(f) || f === parentFen || f === repertoire.rootFen,
    );
    const stillKept = reachableFrom(draft, anchors);
    lost = new Set<NormalizedFen>();
    for (const fen of sub) {
      if (!stillKept.has(fen) && nodes[fen]) lost.add(fen);
    }
  }

  let removedPositions = 0;
  for (const fen of lost) {
    for (const e of nodes[fen]!.edges) deletedEdges[deletedEdgeKey(fen, e.uci)] = deletedAt;
    delete nodes[fen];
    removedPositions += 1;
  }
  return { repertoire: { ...draft, deletedEdges, updatedAt: deletedAt }, removedPositions };
}

/** Number of moves (edges) that would disappear with `deleteEdge`, including the move itself. */
export function countMovesRemovedByDelete(repertoire: Repertoire, parentFen: NormalizedFen, uci: string): number {
  const { repertoire: after } = deleteEdge(repertoire, parentFen, uci);
  const count = (r: Repertoire) => Object.values(r.nodes).reduce((n, node) => n + node.edges.length, 0);
  return count(repertoire) - count(after);
}

/** Rename a repertoire. */
export function renameRepertoire(repertoire: Repertoire, name: string): Repertoire {
  const trimmed = name.trim();
  if (!trimmed || trimmed === repertoire.name) return repertoire;
  return { ...repertoire, name: trimmed, updatedAt: Date.now() };
}
