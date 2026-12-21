/**
 * Stockfish WASM MultiPV 3 + PersonalBook Explorer Fallback.
 *
 * Used whenever Lichess Explorer returns HTTP 401 (no personal API token configured)
 * so the Auto-Builder and Personal Leak Scanner continue working offline / anonymously
 * without crashing or blocking the user.
 */
import { Chess } from 'chess.js';
import type { Square } from 'chess.js';
import type { LichessExplorerMove, LichessExplorerResponse } from './lichessAutoBuilder';
import { normalizeFen } from './pgnCompiler';
import { getAnalysisStockfishBridge } from './engineEvaluator';
import {
  analyzePositionMultiPv,
  type MultiPvLine,
  type StockfishUciBridge,
} from './stockfishDiffEngine';
import type { NormalizedFen, PersonalBook, PersonalMoveStat } from './types';

export interface ExplorerFallbackOptions {
  fen: NormalizedFen | string;
  personalBook?: PersonalBook | null;
  stockfishBridge?: StockfishUciBridge;
  /** Depth used for fallback MultiPV evaluation (default 10). */
  depth?: number;
  /** Optional custom evaluator for deterministic unit testing. */
  evaluateMultiPv?: (fen: string) => Promise<MultiPvLine[]>;
  signal?: AbortSignal;
}

function toFullSixFieldFen(fen: string): string {
  const parts = fen.trim().split(/\s+/);
  if (parts.length === 4) return `${parts.join(' ')} 0 1`;
  return fen.trim();
}

/** Convert White-perspective centipawns to expected White score `[0.08, 0.92]`. */
function cpToWhiteExpectedScore(whiteEvalCp: number): number {
  const logistic = 1 / (1 + Math.pow(10, -whiteEvalCp / 400));
  return Math.min(0.92, Math.max(0.08, logistic));
}

function resolveUciSan(
  board: Chess,
  uci: string,
): { uci: string; san: string } | null {
  if (!uci || uci.length < 4) return null;
  const from = uci.slice(0, 2) as Square;
  const to = uci.slice(2, 4) as Square;
  const promotion = uci.slice(4, 5) || undefined;
  const sim = new Chess(board.fen());
  try {
    const move = sim.move({ from, to, promotion });
    if (!move) return null;
    return {
      uci: `${move.from}${move.to}${move.promotion ?? ''}`,
      san: move.san,
    };
  } catch {
    return null;
  }
}

/**
 * Synthesize a `LichessExplorerResponse`-compatible payload for `fen` by combining
 * the user's `PersonalBook` frequencies/win-rates with local Stockfish `MultiPV 3` analysis.
 * It is marked `estimated`: its game counts are weights for the ranking, not statistics.
 */
export async function synthesizeFallbackExplorerResponse(
  opts: ExplorerFallbackOptions,
): Promise<LichessExplorerResponse> {
  const fullFen = toFullSixFieldFen(String(opts.fen));
  const normFen = normalizeFen(fullFen);
  const board = new Chess(fullFen);
  const sideToMove = board.turn();

  // 1. Obtain Stockfish MultiPV 3 lines (falls back safely to empty list if cancelled).
  let pvLines: MultiPvLine[] = [];
  try {
    if (opts.evaluateMultiPv) {
      pvLines = await opts.evaluateMultiPv(fullFen);
    } else {
      pvLines = await analyzePositionMultiPv(fullFen, opts.depth ?? 10, 3, {
        bridge: opts.stockfishBridge ?? getAnalysisStockfishBridge(),
        signal: opts.signal,
      });
    }
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw err;
    pvLines = [];
  }

  // 2. Collect PersonalBook stats at this normalized FEN.
  const personalNode = opts.personalBook?.nodes[normFen];
  const bookColor = opts.personalBook?.color ?? 'w';
  const personalByUci = new Map<string, PersonalMoveStat>();
  if (personalNode) {
    const primaryMap =
      sideToMove === bookColor ? personalNode.playerMoves : personalNode.opponentMoves;
    const secondaryMap =
      sideToMove === bookColor ? personalNode.opponentMoves : personalNode.playerMoves;

    for (const stat of Object.values(secondaryMap)) {
      personalByUci.set(stat.uci, stat);
    }
    for (const stat of Object.values(primaryMap)) {
      personalByUci.set(stat.uci, stat);
    }
  }

  // Side-to-move evaluation helpers.
  const sideEvalFromLine = (line: MultiPvLine): number => {
    if (line.mate !== undefined) {
      const whiteMateSign = line.mate > 0 ? 1 : -1;
      const sideMateSign = sideToMove === 'w' ? whiteMateSign : -whiteMateSign;
      return sideMateSign * 1500;
    }
    return sideToMove === 'w' ? line.evalCp : -line.evalCp;
  };

  const bestSideEvalCp = pvLines.length > 0 ? Math.max(...pvLines.map(sideEvalFromLine)) : 0;

  // Map PV lines by root move UCI.
  const pvByUci = new Map<string, { line: MultiPvLine; san: string }>();
  for (const line of pvLines) {
    const firstUci = line.pvUci[0];
    if (!firstUci || pvByUci.has(firstUci)) continue;
    const resolved = resolveUciSan(board, firstUci);
    if (!resolved) continue;
    pvByUci.set(resolved.uci, { line, san: resolved.san });
  }

  // Without an engine line or a game of the player's own there is nothing to say about a move. The answer is
  // then empty, rather than a few arbitrary legal moves with made-up statistics.
  const orderedUcis: string[] = [];
  for (const uci of pvByUci.keys()) orderedUcis.push(uci);
  const personalSorted = [...personalByUci.values()].sort((a, b) => b.games - a.games);
  for (const stat of personalSorted) {
    if (!orderedUcis.includes(stat.uci) && resolveUciSan(board, stat.uci)) {
      orderedUcis.push(stat.uci);
    }
  }


  // Build LichessExplorerMove entries combining PersonalBook counts + Stockfish priors.
  const moves: LichessExplorerMove[] = [];
  let totalWhite = 0;
  let totalDraws = 0;
  let totalBlack = 0;

  // Give Stockfish lines prior weights that pass the minimum-sample gate (1,000+ games) while
  // placing rank 2 & 3 inside Venom's 1.5%–15% surprise band alongside the rank 1 mainline.
  const rankPriorVolume = [14000, 2200, 1400];

  for (const uci of orderedUcis) {
    const pvEntry = pvByUci.get(uci);
    const personalStat = personalByUci.get(uci);
    const resolved = pvEntry
      ? { uci, san: pvEntry.san }
      : resolveUciSan(board, uci);
    if (!resolved) continue;

    // Not among the engine's best lines: the loss is unknown, so an engine check has to settle it.
    const evalLossCp = pvEntry
      ? Math.max(0, Math.round(bestSideEvalCp - sideEvalFromLine(pvEntry.line)))
      : undefined;

    let white = 0;
    let draws = 0;
    let black = 0;

    if (personalStat && personalStat.games > 0) {
      // Preserve real player win/draw/loss ratios while scaling above sample gate using Stockfish prior.
      const pWhite = bookColor === 'w' ? personalStat.wins : personalStat.losses;
      const pBlack = bookColor === 'w' ? personalStat.losses : personalStat.wins;
      const pDraws = personalStat.draws;

      if (pvEntry) {
        const sfPriorTotal = rankPriorVolume[(pvEntry.line.rank - 1) as 0 | 1 | 2] ?? 1800;
        const sfWhiteExpect = cpToWhiteExpectedScore(pvEntry.line.evalCp);
        const drawShare = 0.16;
        const sfWhite = Math.round(sfPriorTotal * (1 - drawShare) * sfWhiteExpect);
        const sfDraws = Math.round(sfPriorTotal * drawShare);
        const sfBlack = Math.max(1, sfPriorTotal - sfWhite - sfDraws);

        white = pWhite * 200 + Math.round(sfWhite * 0.5);
        draws = pDraws * 200 + Math.round(sfDraws * 0.5);
        black = pBlack * 200 + Math.round(sfBlack * 0.5);
      } else {
        white = Math.max(1, pWhite * 200);
        draws = pDraws * 200;
        black = Math.max(1, pBlack * 200);
      }
    } else if (pvEntry) {
      const priorTotal = rankPriorVolume[(pvEntry.line.rank - 1) as 0 | 1 | 2] ?? 1800;
      const whiteExpect = cpToWhiteExpectedScore(pvEntry.line.evalCp);
      const drawShare = Math.abs(pvEntry.line.evalCp) <= 45 ? 0.18 : 0.12;
      white = Math.max(1, Math.round(priorTotal * (1 - drawShare) * whiteExpect));
      draws = Math.max(1, Math.round(priorTotal * drawShare));
      black = Math.max(1, priorTotal - white - draws);
    }

    totalWhite += white;
    totalDraws += draws;
    totalBlack += black;

    moves.push({
      uci: resolved.uci,
      san: resolved.san,
      white,
      draws,
      black,
      ...(evalLossCp !== undefined ? { evalLossCp } : {}),
    });
  }

  return {
    white: totalWhite,
    draws: totalDraws,
    black: totalBlack,
    moves,
    estimated: true,
  };
}
