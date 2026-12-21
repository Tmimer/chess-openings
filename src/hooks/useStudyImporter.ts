/**
 * React hook and thin adapters between the study import wizard and `src/core/studyImport`, which does the
 * fetching, parsing, pruning and merging.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { sharedLichessGate } from '../core/lichessGate';
import {
  commitStudyMerge,
  createEmptyRepertoire,
  extractStudyId,
  fetchLichessStudy,
  parseStudyPgn as parseCoreStudyPgn,
  previewStudyMerge,
} from '../core/studyImport';
import type { Color, NormalizedFen, PersonalBook, Repertoire, RepertoireNode } from '../core/types';
import type {
  ParsedStudy,
  RepertoireConflict,
  Side,
  StudyImportOptions,
  StudyMergePreview,
} from '../types/contracts';

export {
  conflictKey,
  extractStudyId,
  PRESET_LICHESS_STUDIES,
  studyOrientation,
  suggestImportOptions,
} from '../core/studyImport';

/* -------------------------------------------------------------------------- */
/* Helpers & Conversions                                                      */
/* -------------------------------------------------------------------------- */

export const LICHESS_RATE_LIMIT_EVENT = 'venomrep:lichess-rate-limit';

export function sideToColor(side: Side): Color {
  return side === 'white' ? 'w' : 'b';
}

export function colorToSide(color: Color): Side {
  return color === 'w' ? 'white' : 'black';
}

/* -------------------------------------------------------------------------- */
/* Fetching and parsing                                                       */
/* -------------------------------------------------------------------------- */

/** Covers every Lichess call of the app: studies, explorer and game export. */
export const getLichessCooldownRemainingMs = (): number => sharedLichessGate.cooldownRemainingMs;

export interface FetchStudyPgnOptions {
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

export const fetchStudyPgn = (studyId: string, opts: FetchStudyPgnOptions = {}) => fetchLichessStudy(studyId, opts);

export const parseStudyPgn = (rawPgn: string, studyId = 'pasted-pgn', sourceUrl = ''): ParsedStudy => {
  const parsed = parseCoreStudyPgn(rawPgn, { studyId });
  return { ...parsed, sourceUrl: sourceUrl || parsed.sourceUrl || 'pasted://pgn' };
};

/** Smart default chapter selection: auto-uncheck model games, intro-only, and custom FEN chapters. */
export function getSmartDefaultChapterIndices(
  study: ParsedStudy,
  includeCustomStartFens = false,
): number[] {
  return study.chapters
    .filter(
      (ch) =>
        !ch.likelyModelGame &&
        !ch.likelyIntroOnly &&
        (includeCustomStartFens || !ch.isCustomStartFen),
    )
    .map((ch) => ch.chapterIndex);
}

/* -------------------------------------------------------------------------- */
/* Preview and merge                                                          */
/* -------------------------------------------------------------------------- */

const emptyTarget = (options: StudyImportOptions, name = ''): Repertoire =>
  createEmptyRepertoire({ id: globalThis.crypto.randomUUID(), name, side: options.repertoireSide });

export const computeStudyMergePreview = (
  study: ParsedStudy,
  existingRepertoire: Repertoire | null,
  options: StudyImportOptions,
  personalBook?: PersonalBook | null,
): StudyMergePreview =>
  previewStudyMerge(existingRepertoire ?? emptyTarget(options), study, options, { personalBook });

export interface StudyImportApplyResult {
  repertoire: Repertoire;
  newlyAddedTrainableNodes: RepertoireNode[];
  newPositionsCount: number;
  newCardsQueuedCount: number;
  transpositionMergesCount: number;
  prunedBranchesCount: number;
  conflictsResolvedCount: number;
  preservedFsrsCardsCount: number;
  droppedReviewedCardsCount: number;
  disconnectedStartFens: NormalizedFen[];
}

export function applyStudyMerge(
  study: ParsedStudy,
  targetRepertoire: Repertoire | null,
  newRepertoireName: string,
  options: StudyImportOptions,
  resolvedConflicts: readonly RepertoireConflict[],
  personalBook?: PersonalBook | null,
  now: Date = new Date(),
): StudyImportApplyResult {
  const target = targetRepertoire ?? emptyTarget(options, newRepertoireName.trim() || `Study ${study.studyId}`);
  const {
    repertoire,
    summary,
    newTrainableNodes,
    droppedReviewedCardsCount,
    disconnectedStartFens,
  } = commitStudyMerge(target, study, options, resolvedConflicts, {
    personalBook,
    now,
  });
  const { conflicts, studyId: _studyId, ...counts } = summary;
  return {
    ...counts,
    repertoire,
    newlyAddedTrainableNodes: newTrainableNodes,
    newCardsQueuedCount: newTrainableNodes.length,
    conflictsResolvedCount: conflicts.length,
    droppedReviewedCardsCount,
    disconnectedStartFens,
  };
}

/* -------------------------------------------------------------------------- */
/* React Hook                                                                 */
/* -------------------------------------------------------------------------- */

export interface UseStudyImporterOptions {
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
}

export function useStudyImporter(opts: UseStudyImporterOptions = {}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [parsedStudy, setParsedStudy] = useState<ParsedStudy | null>(null);
  const [cooldownSec, setCooldownSec] = useState<number>(() =>
    Math.ceil(getLichessCooldownRemainingMs() / 1000),
  );
  const fetchAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      fetchAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const syncCooldown = () => {
      setCooldownSec(Math.ceil(getLichessCooldownRemainingMs() / 1000));
    };
    globalThis.addEventListener?.(LICHESS_RATE_LIMIT_EVENT, syncCooldown);
    if (cooldownSec <= 0) {
      return () => {
        globalThis.removeEventListener?.(LICHESS_RATE_LIMIT_EVENT, syncCooldown);
      };
    }
    const interval = setInterval(syncCooldown, 1000);
    return () => {
      clearInterval(interval);
      globalThis.removeEventListener?.(LICHESS_RATE_LIMIT_EVENT, syncCooldown);
    };
  }, [cooldownSec]);

  const loadFromStudyUrlOrId = useCallback(
    async (input: string): Promise<ParsedStudy | null> => {
      const id = extractStudyId(input);
      if (!id) {
        setError('Enter a valid Lichess Study URL (https://lichess.org/study/XXXXXXXX) or 8-character Study ID.');
        return null;
      }
      fetchAbortRef.current?.abort();
      const controller = new AbortController();
      fetchAbortRef.current = controller;
      setLoading(true);
      setError(null);
      try {
        const res = await fetchStudyPgn(id, {
          apiBaseUrl: opts.apiBaseUrl,
          fetchFn: opts.fetchFn,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return null;
        const parsed = parseStudyPgn(res.pgn, id, `https://lichess.org/study/${id}`);
        if (parsed.chapters.length === 0) {
          throw new Error('No chapters found in the fetched Lichess study PGN.');
        }
        setParsedStudy(parsed);
        return parsed;
      } catch (err) {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return null;
        }
        setCooldownSec(Math.ceil(getLichessCooldownRemainingMs() / 1000));
        setError(err instanceof Error ? err.message : 'Failed to load Lichess study.');
        return null;
      } finally {
        if (fetchAbortRef.current === controller) {
          setLoading(false);
        }
      }
    },
    [opts.apiBaseUrl, opts.fetchFn],
  );

  const loadFromRawPgn = useCallback((rawPgn: string, label = 'pasted-pgn'): ParsedStudy | null => {
    setError(null);
    if (!rawPgn.trim()) {
      setError('Paste PGN text or drop a .pgn file before continuing.');
      return null;
    }
    try {
      const parsed = parseStudyPgn(rawPgn, label, 'pasted://pgn');
      if (parsed.chapters.length === 0) {
        setError('Could not find any valid PGN chapters in the provided text.');
        return null;
      }
      setParsedStudy(parsed);
      return parsed;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to parse PGN.');
      return null;
    }
  }, []);

  const resetStudy = useCallback(() => {
    setParsedStudy(null);
    setError(null);
  }, []);

  return {
    loading,
    error,
    setError,
    parsedStudy,
    cooldownSec,
    loadFromStudyUrlOrId,
    loadFromRawPgn,
    resetStudy,
  };
}
