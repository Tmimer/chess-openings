/**
 * Centipawn arithmetic that survives mate scores.
 *
 * The engine bridge encodes "mate in N" as about ±10 000 cp so that plain comparisons still sort lines
 * correctly. Those numbers must not be *subtracted*: "mate in 3" against "+8" would be a gap of 9 000 cp, and
 * giving up a mate for a still completely won position would look like an enormous blunder.
 */

/** From here on a side is simply winning; differences beyond it carry no information. */
export const DECISIVE_EVAL_CP = 1000;

/** `cp` limited to ±{@link DECISIVE_EVAL_CP}. Mate scores become "decisive"; `NaN` becomes 0. */
export function capEvalCp(cp: number): number {
  if (Number.isNaN(cp)) return 0;
  return Math.max(-DECISIVE_EVAL_CP, Math.min(DECISIVE_EVAL_CP, cp));
}

/** Centipawns lost by ending up with `afterCp` instead of `bestCp` (same point of view), never negative. */
export function evalLossBetween(bestCp: number, afterCp: number): number {
  return Math.max(0, Math.round(capEvalCp(bestCp) - capEvalCp(afterCp)));
}
