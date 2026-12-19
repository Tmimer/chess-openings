import { Chess } from 'chess.js';
import { createEmptyCard } from 'ts-fsrs';
import {
  computeSharpnessAndCliff,
  DEFAULT_MIN_CANDIDATE_GAMES,
  detectOpeningStem,
  findSanPathToFen,
  formatStemLine,
  MIN_CANDIDATE_GAMES_PRESETS,
  scanRepertoireGaps,
  selectOpponentReplies,
  toCandidateEngineEval,
} from '../../core/lichessAutoBuilder';
export {
  DEFAULT_MIN_CANDIDATE_GAMES,
  detectOpeningStem,
  findSanPathToFen,
  formatStemLine,
  MIN_CANDIDATE_GAMES_PRESETS,
  scanRepertoireGaps,
};
import type {
  AutoBuildBranchOptions,
  LichessExplorerMove,
  LichessExplorerResponse,
} from '../../core/lichessAutoBuilder';
import type { SharpnessAndCliffResult } from '../../core/personalBookEngine';
import { normalizeFen, STANDARD_START_FEN } from '../../core/pgnCompiler';
import { fromFsrsCard } from '../../core/types';
import type {
  Color,
  NormalizedFen,
  PersonalBook,
  PersonalMoveStat,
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
  minCandidateGames: DEFAULT_MIN_CANDIDATE_GAMES,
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

/**
 * Add `edge` to `node`. If the move is already recorded, what the user has there stays (comment, marks,
 * drawings, sync times): statistics are refreshed, and only empty spots are filled from `edge`.
 */
export function upsertEdgeOnNode(node: RepertoireNode, edge: RepertoireEdge): void {
  const index = node.edges.findIndex((e) => e.uci === edge.uci);
  const existing = node.edges[index];
  const cloned = cloneEdge(edge);
  if (!existing) {
    node.edges.push(cloned);
    return;
  }
  const { gameCount, winRate, drawRate, venomScore, evalCp } = cloned;
  const stats = Object.fromEntries(
    Object.entries({ gameCount, winRate, drawRate, venomScore, evalCp }).filter(([, v]) => v !== undefined),
  );
  const hasDrawings = existing.annotations.arrows.length + existing.annotations.circles.length > 0;
  node.edges[index] = {
    ...existing,
    ...stats,
    ...(existing.nags.length === 0 ? { nags: cloned.nags } : {}),
    ...(hasDrawings ? {} : { annotations: cloned.annotations }),
    ...(!existing.comment && cloned.comment ? { comment: cloned.comment } : {}),
  };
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

/* -------------------------------------------------------------------------- */
/* Personal Book Bias & Habit Replacement Helpers                             */
/* -------------------------------------------------------------------------- */

export interface PersonalHabitSummary {
  uci: string;
  san: string;
  nextFen: NormalizedFen;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  winRate: number;
  drawRate: number;
  totalNodeGames: number;
  playerMovesByUci: Record<string, PersonalMoveStat>;
}

export interface HabitReplacementEntry {
  fen: NormalizedFen;
  previousHabitUci: string;
  previousHabitSan: string;
  previousGames: number;
  previousWinRate: number;
  previousDrawRate: number;
  replacementUci: string;
  replacementSan: string;
  replacementVenomScore?: number;
  replacementWinRate?: number;
}

/**
 * Inspect `personalBook` at `fenBefore` and return the user's most-played personal habit
 * (if any played move with `games > 0` exists).
 */
export function detectPersonalHabitAtNode(
  fenBefore: NormalizedFen,
  personalBook?: PersonalBook | null,
): PersonalHabitSummary | null {
  if (!personalBook) return null;
  const node = personalBook.nodes[fenBefore];
  if (!node) return null;

  const playerMoves = Object.values(node.playerMoves)
    .filter((m) => m.games > 0)
    .sort((a, b) => b.games - a.games || b.lastPlayedMs - a.lastPlayedMs);

  const top = playerMoves[0];
  if (!top) return null;

  return {
    uci: top.uci,
    san: top.san,
    nextFen: top.nextFen,
    games: top.games,
    wins: top.wins,
    draws: top.draws,
    losses: top.losses,
    winRate: top.games > 0 ? top.wins / top.games : 0,
    drawRate: top.games > 0 ? top.draws / top.games : 0,
    totalNodeGames: Math.max(node.totalGames, top.games),
    playerMovesByUci: node.playerMoves,
  };
}

/**
 * Return a map of opponent move UCI -> games faced in the player's personal book at `fenBefore`.
 */
export function getPersonalOpponentMoveCounts(
  fenBefore: NormalizedFen,
  personalBook?: PersonalBook | null,
): Record<string, number> {
  if (!personalBook) return {};
  const node = personalBook.nodes[fenBefore];
  if (!node) return {};
  const map: Record<string, number> = {};
  for (const opp of Object.values(node.opponentMoves)) {
    if (opp.games > 0) {
      map[opp.uci] = opp.games;
    }
  }
  return map;
}

/**
 * Select and prioritize opponent replies by combining `selectOpponentReplies` with the
 * opponent replies the player actually faces in `personalBook.nodes[fenBefore].opponentMoves`.
 *
 * - Opponent replies actually faced in the player's indexed games (`games > 0`) are included
 *   (even if below Lichess population `minOpponentFreq`) and ordered first by personal frequency.
 */
export function selectPersonalBiasedOpponentReplies(
  fenBefore: NormalizedFen,
  response: LichessExplorerResponse,
  config: VenomConfig,
  personalBook?: PersonalBook | null,
): RepertoireEdge[] {
  const baseReplies = selectOpponentReplies(fenBefore, response, config);
  if (!personalBook) return baseReplies;

  const personalNode = personalBook.nodes[fenBefore];
  if (!personalNode) return baseReplies;

  const personalOppMoves = Object.values(personalNode.opponentMoves)
    .filter((m) => m.games > 0)
    .sort((a, b) => b.games - a.games);

  if (personalOppMoves.length === 0) return baseReplies;

  const turn: Color = fenBefore.split(' ')[1] === 'b' ? 'b' : 'w';
  const byUci = new Map<string, RepertoireEdge>();
  for (const edge of baseReplies) {
    byUci.set(edge.uci, edge);
  }

  for (const pm of personalOppMoves) {
    if (byUci.has(pm.uci)) continue;
    const rawMatch = response.moves.find((m) => m.uci === pm.uci || m.san === pm.san);
    if (rawMatch) {
      const gameCount = (rawMatch.white ?? 0) + (rawMatch.draws ?? 0) + (rawMatch.black ?? 0);
      const wins = turn === 'w' ? (rawMatch.white ?? 0) : (rawMatch.black ?? 0);
      byUci.set(pm.uci, {
        uci: pm.uci,
        san: pm.san,
        nextFen: pm.nextFen,
        nags: [],
        annotations: { arrows: [], circles: [] },
        gameCount: Math.max(gameCount, pm.games),
        winRate: gameCount > 0 ? wins / gameCount : pm.wins / pm.games,
        drawRate: gameCount > 0 ? (rawMatch.draws ?? 0) / gameCount : pm.draws / pm.games,
        evalCp: rawMatch.evalCp,
      });
    } else {
      byUci.set(pm.uci, {
        uci: pm.uci,
        san: pm.san,
        nextFen: pm.nextFen,
        nags: [],
        annotations: { arrows: [], circles: [] },
        gameCount: pm.games,
        winRate: pm.games > 0 ? pm.losses / pm.games : 0.5,
        drawRate: pm.games > 0 ? pm.draws / pm.games : 0,
      });
    }
  }

  const personalGamesByUci = getPersonalOpponentMoveCounts(fenBefore, personalBook);

  return Array.from(byUci.values()).sort((a, b) => {
    const pA = personalGamesByUci[a.uci] ?? 0;
    const pB = personalGamesByUci[b.uci] ?? 0;
    if (pA !== pB) return pB - pA;
    return (b.gameCount ?? 0) - (a.gameCount ?? 0);
  });
}

/**
 * Scan a built `repertoire` against `personalBook` and return all positions where the
 * builder's recommended move replaces the user's most-played personal habit.
 */
export function findHabitReplacementsInRepertoire(
  repertoire: Repertoire,
  personalBook?: PersonalBook | null,
): HabitReplacementEntry[] {
  if (!personalBook) return [];
  const entries: HabitReplacementEntry[] = [];

  for (const node of Object.values(repertoire.nodes)) {
    if (node.turn !== repertoire.color || node.edges.length === 0) continue;
    const habit = detectPersonalHabitAtNode(node.fen, personalBook);
    if (!habit) continue;

    const chosen = node.edges[0]!;
    if (chosen.uci !== habit.uci) {
      entries.push({
        fen: node.fen,
        previousHabitUci: habit.uci,
        previousHabitSan: habit.san,
        previousGames: habit.games,
        previousWinRate: habit.winRate,
        previousDrawRate: habit.drawRate,
        replacementUci: chosen.uci,
        replacementSan: chosen.san,
        replacementVenomScore: chosen.venomScore,
        replacementWinRate: chosen.winRate,
      });
    }
  }

  return entries.sort((a, b) => b.previousGames - a.previousGames);
}

/* -------------------------------------------------------------------------- */
/* Anti-Dry Sharpness & Opponent Cliff Filtering Helpers                      */
/* -------------------------------------------------------------------------- */

function resolveNextFenForExplorerMove(
  fenBefore: NormalizedFen,
  rawMove: LichessExplorerMove,
  fallbackUci?: string,
): NormalizedFen | null {
  try {
    const chess = new Chess(`${fenBefore} 0 1`);
    let played = null;
    if (rawMove.san) {
      try {
        played = chess.move(rawMove.san);
      } catch {
        played = null;
      }
    }
    const uci = rawMove.uci || fallbackUci || '';
    if (!played && uci.length >= 4) {
      const from = uci.slice(0, 2);
      const to = uci.slice(2, 4);
      const promotion = uci.slice(4, 5) || undefined;
      try {
        played = chess.move({ from, to, promotion });
      } catch {
        played = null;
      }
    }
    return played ? normalizeFen(chess.fen()) : null;
  } catch {
    return null;
  }
}

/**
 * Synthesize fallback MultiPV evaluations when a Lichess Explorer move does not carry
 * explicit `multiPvEvalsCp` (e.g., from evalCp + drawRate/pickRate heuristic).
 */
function resolveMultiPvEvals(rawMove: LichessExplorerMove | undefined, edge?: RepertoireEdge): number[] {
  if (rawMove?.multiPvEvalsCp && rawMove.multiPvEvalsCp.length > 0) {
    return rawMove.multiPvEvalsCp;
  }
  const baseEval = rawMove?.evalCp ?? edge?.evalCp ?? 0;
  const drawRate =
    edge?.drawRate ??
    (() => {
      if (!rawMove) return 0.25;
      const total = (rawMove.white ?? 0) + (rawMove.draws ?? 0) + (rawMove.black ?? 0);
      return total > 0 ? (rawMove.draws ?? 0) / total : 0.25;
    })();
  // Estimate MultiPV spread from decisiveness when explicit MultiPV lines aren't attached
  const spread = Math.max(0, Math.round((1 - drawRate) * 70));
  return [baseEval, baseEval - Math.round(spread * 0.75), baseEval - spread];
}

/**
 * Compute `SharpnessAndCliffResult` (`{ sharpnessIndex, opponentCliffCp, isDry }`) for
 * a set of candidate edges at `fenBefore` using `computeSharpnessAndCliff`.
 */
export function evaluateCandidatesSharpness(
  candidates: RepertoireEdge[],
  response?: LichessExplorerResponse,
): Record<string, SharpnessAndCliffResult> {
  const result: Record<string, SharpnessAndCliffResult> = {};
  for (const cand of candidates) {
    const rawMatch = response?.moves.find((m) => m.uci === cand.uci || m.san === cand.san);
    const drawRate =
      cand.drawRate ??
      (() => {
        if (!rawMatch) return 0;
        const total = (rawMatch.white ?? 0) + (rawMatch.draws ?? 0) + (rawMatch.black ?? 0);
        return total > 0 ? (rawMatch.draws ?? 0) / total : 0;
      })();
    const multiPv = resolveMultiPvEvals(rawMatch, cand);
    result[cand.uci] = computeSharpnessAndCliff(multiPv, drawRate, cand.nextFen);
  }
  return result;
}

/**
 * Filter out dry (`isDry === true`) and flat-cliff (`opponentCliffCp < minOpponentCliffCp`)
 * candidates when Anti-Dry / Force Sharpness is enabled.
 */
export function filterAntiDryCandidates(
  candidates: RepertoireEdge[],
  sharpnessMap: Record<string, SharpnessAndCliffResult>,
  antiDryEnabled: boolean,
  minOpponentCliffCp: number,
): { filtered: RepertoireEdge[]; removedCount: number } {
  if (!antiDryEnabled) {
    return { filtered: candidates, removedCount: 0 };
  }
  const filtered = candidates.filter((cand) => {
    const metrics = sharpnessMap[cand.uci] ?? computeSharpnessAndCliff([], cand.drawRate ?? 0, cand.nextFen);
    return !metrics.isDry && metrics.opponentCliffCp >= minOpponentCliffCp;
  });
  return {
    filtered,
    removedCount: Math.max(0, candidates.length - filtered.length),
  };
}

/**
 * Wrap `evaluateMoveDropCp` so that when `antiDryEnabled` is active, any move flagged as
 * `isDry` or with `opponentCliffCp < minOpponentCliffCp` by `computeSharpnessAndCliff`
 * receives a disqualifying centipawn loss (`maxEvalDropCp + 1000`).
 */
export function createAntiDryEvalDropGate(options: {
  antiDryEnabled: boolean;
  minOpponentCliffCp: number;
  maxEvalDropCp: number;
  baseEvaluateMoveDropCp?: AutoBuildBranchOptions['evaluateMoveDropCp'];
}): AutoBuildBranchOptions['evaluateMoveDropCp'] {
  const { antiDryEnabled, minOpponentCliffCp, maxEvalDropCp, baseEvaluateMoveDropCp } = options;
  if (!antiDryEnabled) {
    return baseEvaluateMoveDropCp;
  }

  return async (fenBefore: NormalizedFen, uci: string, rawMove: LichessExplorerMove, context) => {
    // Run the base (Stockfish) evaluator first so the cliff uses real MultiPV 3 when available.
    const engine = baseEvaluateMoveDropCp
      ? toCandidateEngineEval(await baseEvaluateMoveDropCp(fenBefore, uci, rawMove, context))
      : undefined;
    const enrichedMove: LichessExplorerMove = {
      ...rawMove,
      ...(engine?.evalCp !== undefined ? { evalCp: engine.evalCp } : {}),
      ...(engine?.multiPvEvalsCp && engine.multiPvEvalsCp.length > 0
        ? { multiPvEvalsCp: engine.multiPvEvalsCp }
        : {}),
    };

    const total = (rawMove.white ?? 0) + (rawMove.draws ?? 0) + (rawMove.black ?? 0);
    const drawRate = total > 0 ? (rawMove.draws ?? 0) / total : 0;
    const nextFen = resolveNextFenForExplorerMove(fenBefore, rawMove, uci) ?? fenBefore;
    const multiPv = resolveMultiPvEvals(enrichedMove);
    const metrics = computeSharpnessAndCliff(multiPv, drawRate, nextFen);

    if (metrics.isDry || metrics.opponentCliffCp < minOpponentCliffCp) {
      return { ...engine, evalLossCp: maxEvalDropCp + 1000 };
    }
    // Without an answer from the engine the move is unverified. Say so (the builder leaves it out) instead of
    // passing it as sound.
    const evalLossCp = engine?.evalLossCp ?? rawMove.evalLossCp ?? (baseEvaluateMoveDropCp ? undefined : 0);
    return evalLossCp === undefined ? engine : { ...engine, evalLossCp };
  };
}
