/**
 * Lichess auto-builder.  STUB (Phase 0) — implementation owned by a later phase.
 *
 * Invariant #2: every request to explorer.lichess.ovh MUST go through a serialized
 * single-concurrency queue with IndexedDB caching and 60 s backoff on HTTP 429.
 */
import type { Color, NormalizedFen, Repertoire, RepertoireEdge, VenomConfig } from './types';

export interface BuildRepertoireOptions {
  id: string;
  name: string;
  color: Color;
  /** Defaults to the standard starting position. */
  rootFen?: NormalizedFen;
  config: VenomConfig;
  signal?: AbortSignal;
  /** Called as the tree grows with the current node count. */
  onProgress?: (nodeCount: number) => void;
}

/** Candidate-move statistics from the Lichess explorer (inputs to the Venom Score). */
export interface VenomScoreInput {
  winRate: number;
  drawRate: number;
  /** Fraction (0..1) of games in which this move was chosen. */
  pickRate: number;
  /** Centipawns lost vs. the engine's best move (Stockfish soundness gate). */
  evalLossCp: number;
}

/** Build a repertoire by walking the Lichess explorer and scoring candidates. */
export function buildRepertoire(_opts: BuildRepertoireOptions): Promise<Repertoire> {
  throw new Error('not implemented: buildRepertoire');
}

/**
 * Venom Score: win-rate in bracket x decisiveness (1 - drawRate) + surprise bonus for
 * 1.5% <= pickRate <= 15%, gated by `evalLossCp <= config.maxEvalDropCp`.
 * Returns `null` when the soundness gate rejects the move.
 */
export function computeVenomScore(_input: VenomScoreInput, _config: VenomConfig): number | null {
  throw new Error('not implemented: computeVenomScore');
}

/** Rank candidate edges (best first) for a position under the given config. */
export function rankCandidates(
  _candidates: RepertoireEdge[],
  _config: VenomConfig,
): RepertoireEdge[] {
  throw new Error('not implemented: rankCandidates');
}
