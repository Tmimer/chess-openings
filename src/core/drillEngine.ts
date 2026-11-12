/**
 * Drill engine — 3-tier FSRS second-chance protocol.  STUB (Phase 0) — implementation owned by a later phase.
 *
 * Invariant #5:
 *  - 1st try correct -> Rating.Good (Rating.Easy if < 2500 ms).
 *  - 1st try wrong   -> bounce piece back, hint origin square, allow 2nd try. Even if the 2nd try
 *    succeeds: flag AssistedRecall, grade Rating.Again, append to the end-of-session cold re-drill queue.
 *  - 2nd try wrong   -> reveal green arrow + comments, force the user to play the move, grade
 *    Rating.Again, require 2 cold hits to clear the session.
 */
import type { DrillAttemptResult, RepertoireNode } from './types';

export interface GradeAttemptInput {
  node: RepertoireNode;
  attemptNumber: 1 | 2;
  correct: boolean;
  /** Time from position shown to move played, in ms. */
  elapsedMs: number;
  /** Nodes currently in the session's cold re-drill queue. */
  sessionRemainingWeakCount: number;
}

/** Decide the outcome of a single attempt (status, hint square, FSRS rating, queue size). */
export function gradeAttempt(_input: GradeAttemptInput): DrillAttemptResult {
  throw new Error('not implemented: gradeAttempt');
}

/** ts-fsrs rating for a first-try result: 3 (Good), 4 (Easy if < 2500 ms) or 1 (Again). */
export function ratingForFirstTry(_correct: boolean, _elapsedMs: number): 1 | 3 | 4 {
  throw new Error('not implemented: ratingForFirstTry');
}
