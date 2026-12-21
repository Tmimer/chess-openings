import { useCallback, useEffect, useMemo, useState } from 'react';
import { clsx } from 'clsx';
import { ArrowLeft, ArrowRight, BookOpen, Check, X } from 'lucide-react';
import type { PersonalBook, Repertoire, RepertoireNode } from '../../core/types';
import type {
  ParsedStudy,
  PresetLichessStudy,
  RepertoireConflict,
  Side,
  StudyImportOptions,
} from '../../types/contracts';
import {
  applyStudyMerge,
  colorToSide,
  computeStudyMergePreview,
  conflictKey,
  studyOrientation,
  suggestImportOptions,
  useStudyImporter,
} from '../../hooks/useStudyImporter';
import type { StudyImportApplyResult } from '../../hooks/useStudyImporter';
import { ChapterTriageStep } from './ChapterTriageStep';
import { ConflictResolverStep } from './ConflictResolverStep';
import { ImportSummaryStep } from './ImportSummaryStep';
import { NEW_STUDY_REPERTOIRE_ID, StudySourceStep } from './StudySourceStep';

export interface StudyImportModalProps {
  open: boolean;
  onClose: () => void;
  repertoires: Repertoire[];
  activeRepertoire: Repertoire;
  personalBooks?: { white?: PersonalBook | null; black?: PersonalBook | null };
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
  onImportComplete: (
    result: StudyImportApplyResult,
    action: 'drill-new' | 'explore' | 'close',
  ) => void;
}

type WizardStep = 1 | 2 | 3 | 4;

const STEP_LABELS: ReadonlyArray<{ step: WizardStep; title: string; shortTitle: string }> = [
  { step: 1, title: 'Source & Presets', shortTitle: 'Source' },
  { step: 2, title: 'Chapter Triage', shortTitle: 'Triage' },
  { step: 3, title: 'Conflicts', shortTitle: 'Conflicts' },
  { step: 4, title: 'Confirm', shortTitle: 'Done' },
];

function StudyImportDialog({
  onClose,
  repertoires,
  activeRepertoire,
  personalBooks,
  apiBaseUrl,
  fetchFn,
  onImportComplete,
}: Omit<StudyImportModalProps, 'open'>) {
  const importer = useStudyImporter({ apiBaseUrl, fetchFn });

  const [step, setStep] = useState<WizardStep>(1);
  const [targetRepertoireId, setTargetRepertoireId] = useState<string>(activeRepertoire.id);
  const [newRepertoireName, setNewRepertoireName] = useState<string>('');
  const [repertoireSide, setRepertoireSide] = useState<Side>(() =>
    colorToSide(activeRepertoire.color),
  );
  /** The user picked the side; until then a new repertoire takes the side the study is written for. */
  const [sideChosen, setSideChosen] = useState<boolean>(false);

  const [importOptions, setImportOptions] = useState<StudyImportOptions>({
    targetRepertoireId: activeRepertoire.id,
    repertoireSide: colorToSide(activeRepertoire.color),
    selectedChapterIndices: [],
    maxPlyDepth: 22,
    includeCustomStartFens: false,
    stripModelGames: true,
    conflictStrategy: 'ask',
  });

  const [conflictResolutions, setConflictResolutions] = useState<
    Record<string, NonNullable<RepertoireConflict['resolution']>>
  >({});
  const [applyResult, setApplyResult] = useState<StudyImportApplyResult | null>(null);

  // Lock background page scroll while modal is open & support Esc close
  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (!e.defaultPrevented && e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const targetRepertoire: Repertoire | null = useMemo(
    () =>
      targetRepertoireId === NEW_STUDY_REPERTOIRE_ID
        ? null
        : (repertoires.find((r) => r.id === targetRepertoireId) ?? null),
    [targetRepertoireId, repertoires],
  );

  const effectiveSide: Side = targetRepertoire
    ? colorToSide(targetRepertoire.color)
    : repertoireSide;

  const activePersonalBook: PersonalBook | null = useMemo(() => {
    if (!personalBooks) return null;
    return effectiveSide === 'white' ? (personalBooks.white ?? null) : (personalBooks.black ?? null);
  }, [personalBooks, effectiveSide]);

  const effectiveOptions: StudyImportOptions = useMemo(
    () => ({
      ...importOptions,
      targetRepertoireId,
      repertoireSide: effectiveSide,
    }),
    [importOptions, targetRepertoireId, effectiveSide],
  );

  const preview = useMemo(() => {
    if (!importer.parsedStudy) return null;
    return computeStudyMergePreview(
      importer.parsedStudy,
      targetRepertoire,
      effectiveOptions,
      activePersonalBook,
    );
  }, [importer.parsedStudy, targetRepertoire, effectiveOptions, activePersonalBook]);

  const conflictsWithResolutions: RepertoireConflict[] = useMemo(() => {
    if (!preview) return [];
    return preview.conflicts.map((c) => ({
      ...c,
      resolution: conflictResolutions[conflictKey(c)] ?? c.resolution,
    }));
  }, [preview, conflictResolutions]);

  const allConflictsResolved = useMemo(
    () =>
      conflictsWithResolutions.length === 0 ||
      conflictsWithResolutions.every((c) => Boolean(c.resolution)),
    [conflictsWithResolutions],
  );

  const initializeTriageFromStudy = useCallback(
    (study: ParsedStudy, preset?: PresetLichessStudy) => {
      const detectedSide = preset?.side ?? studyOrientation(study);
      const nextSide: Side = targetRepertoire
        ? colorToSide(targetRepertoire.color)
        : sideChosen
          ? repertoireSide
          : (detectedSide ?? repertoireSide);
      if (detectedSide && !sideChosen) setRepertoireSide(detectedSide);
      const suggested = suggestImportOptions(study, {
        repertoireId: targetRepertoireId,
        side: nextSide,
      });
      const selectedChapterIndices = suggested.selectedChapterIndices.filter((idx) => {
        const ch = study.chapters.find((c) => c.chapterIndex === idx);
        return ch ? suggested.includeCustomStartFens || !ch.isCustomStartFen : false;
      });
      const defaultMaxPly = preset?.id === 'ziQkKAAk' ? 30 : suggested.maxPlyDepth;
      setImportOptions((prev) => ({
        ...prev,
        selectedChapterIndices,
        maxPlyDepth: defaultMaxPly,
        includeCustomStartFens: suggested.includeCustomStartFens,
        stripModelGames: suggested.stripModelGames,
        minReachProbability: undefined,
      }));
      setConflictResolutions({});
      setStep(2);
    },
    [sideChosen, targetRepertoire, repertoireSide, targetRepertoireId],
  );

  const handleFetchStudy = async (urlOrId: string, preset?: PresetLichessStudy) => {
    const parsed = await importer.loadFromStudyUrlOrId(urlOrId);
    if (parsed) {
      initializeTriageFromStudy(parsed, preset);
    }
  };

  const handleParseRawPgn = (rawPgn: string, label?: string) => {
    const parsed = importer.loadFromRawPgn(rawPgn, label);
    if (parsed) {
      initializeTriageFromStudy(parsed);
    }
  };

  const runFinalMerge = useCallback(() => {
    if (!importer.parsedStudy) return;
    const result = applyStudyMerge(
      importer.parsedStudy,
      targetRepertoire,
      newRepertoireName.trim() || `Study ${importer.parsedStudy.studyId}`,
      effectiveOptions,
      conflictsWithResolutions,
      activePersonalBook,
    );
    setApplyResult(result);
    setStep(4);
    // Persist immediately so closing the modal doesn't lose the import
    onImportComplete(result, 'close');
  }, [
    importer.parsedStudy,
    targetRepertoire,
    newRepertoireName,
    effectiveOptions,
    conflictsWithResolutions,
    activePersonalBook,
    onImportComplete,
  ]);

  const handleContinueFromTriage = () => {
    if (!preview) return;
    if (preview.conflicts.length > 0) {
      setStep(3);
    } else {
      runFinalMerge();
    }
  };

  const handleResolveOne = useCallback(
    (conflict: RepertoireConflict, resolution: NonNullable<RepertoireConflict['resolution']>) => {
      setConflictResolutions((prev) => ({ ...prev, [conflictKey(conflict)]: resolution }));
    },
    [],
  );

  const handleResolveAll = useCallback(
    (resolution: NonNullable<RepertoireConflict['resolution']>) => {
      if (!preview) return;
      const next: Record<string, NonNullable<RepertoireConflict['resolution']>> = {};
      for (const c of preview.conflicts) {
        next[conflictKey(c)] = resolution;
      }
      setConflictResolutions(next);
    },
    [preview],
  );

  const canProceedTriage = effectiveOptions.selectedChapterIndices.length > 0;

  return (
    <div
      data-testid="study-import-backdrop"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 p-0 backdrop-blur-xs sm:items-center sm:p-4"
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Lichess Study Importer"
        data-testid="study-import-modal"
        className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-t-2xl bg-neutral-900 text-neutral-100 shadow-2xl ring-1 ring-white/15 sm:rounded-2xl"
      >
        {/* Header + 4-Step Progress Stepper */}
        <header className="border-b border-white/10 px-4 py-3.5 sm:px-5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-violet-600/25 ring-1 ring-violet-400/50">
                <BookOpen className="h-4 w-4 text-violet-300" aria-hidden="true" />
              </div>
              <div>
                <h2 className="text-base font-bold leading-tight text-white">
                  Lichess Study Importer
                </h2>
                <p className="text-[11px] text-neutral-400">
                  Multi-chapter triage, depth pruning &amp; conflict-safe DAG merge
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close Study Importer"
              data-testid="close-study-import-btn"
              className="rounded-full p-2 text-neutral-400 transition hover:bg-white/10 hover:text-white"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>

          <ol
            aria-label="Import wizard steps"
            className="mt-3 grid grid-cols-4 gap-1.5 text-[11px]"
          >
            {STEP_LABELS.map((item) => {
              const isCurrent = step === item.step;
              const isDone = step > item.step;
              const isSkipped =
                item.step === 3 &&
                step === 4 &&
                (applyResult?.conflictsResolvedCount ?? 0) === 0;
              return (
                <li
                  key={item.step}
                  data-testid={`wizard-step-${item.step}`}
                  className={clsx(
                    'flex items-center gap-1.5 rounded-lg px-2 py-1.5 font-medium ring-1 transition',
                    isCurrent
                      ? 'bg-violet-600/25 text-violet-100 ring-violet-400/60'
                      : isDone && !isSkipped
                        ? 'bg-emerald-500/15 text-emerald-200 ring-emerald-400/35'
                        : 'bg-neutral-950/60 text-neutral-500 ring-white/5',
                  )}
                >
                  <span
                    className={clsx(
                      'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full font-mono text-[10px] font-bold',
                      isCurrent
                        ? 'bg-violet-500 text-white'
                        : isDone && !isSkipped
                          ? 'bg-emerald-500 text-neutral-950'
                          : 'bg-white/10 text-neutral-400',
                    )}
                  >
                    {isDone && !isSkipped ? <Check className="h-2.5 w-2.5" /> : item.step}
                  </span>
                  <span className="truncate sm:hidden">{item.shortTitle}</span>
                  <span className="hidden truncate sm:inline">{item.title}</span>
                </li>
              );
            })}
          </ol>
        </header>

        {/* Scrollable Step Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5">
          {step === 1 && (
            <StudySourceStep
              repertoires={repertoires}
              targetRepertoireId={targetRepertoireId}
              onTargetRepertoireIdChange={setTargetRepertoireId}
              newRepertoireName={newRepertoireName}
              onNewRepertoireNameChange={setNewRepertoireName}
              repertoireSide={repertoireSide}
              onRepertoireSideChange={(side) => {
                setRepertoireSide(side);
                setSideChosen(true);
              }}
              loading={importer.loading}
              error={importer.error}
              cooldownSec={importer.cooldownSec}
              onFetchStudy={handleFetchStudy}
              onParseRawPgn={handleParseRawPgn}
            />
          )}

          {step === 2 && importer.parsedStudy && preview && (
            <ChapterTriageStep
              study={importer.parsedStudy}
              options={effectiveOptions}
              preview={preview}
              onChangeOptions={setImportOptions}
            />
          )}

          {step === 3 && preview && (
            <ConflictResolverStep
              conflicts={conflictsWithResolutions}
              existingRepertoire={targetRepertoire}
              personalBook={activePersonalBook}
              onResolveOne={handleResolveOne}
              onResolveAll={handleResolveAll}
              onConfirmComplete={runFinalMerge}
            />
          )}

          {step === 4 && applyResult && (
            <ImportSummaryStep
              result={applyResult}
              onStartDrillingNewLines={() => onImportComplete(applyResult, 'drill-new')}
              onExploreTree={() => onImportComplete(applyResult, 'explore')}
            />
          )}
        </div>

        {/* Footer Navigation */}
        {step !== 4 && (
          <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 bg-neutral-950/70 px-4 py-3 sm:px-5">
            {step === 1 ? (
              <>
                <span className="text-[11px] text-neutral-500">
                  Supports Lichess study URLs, multi-chapter PGNs, RAVs, NAGs &amp; [%cal]/[%csl]
                </span>
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg px-4 py-2 text-xs font-medium text-neutral-300 ring-1 ring-white/15 hover:bg-white/10"
                >
                  Cancel
                </button>
              </>
            ) : step === 2 ? (
              <>
                <button
                  type="button"
                  data-testid="triage-back-btn"
                  onClick={() => setStep(1)}
                  className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium text-neutral-300 ring-1 ring-white/15 hover:bg-white/10"
                >
                  <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Change Source</span>
                </button>
                <button
                  type="button"
                  data-testid="triage-continue-btn"
                  disabled={!canProceedTriage}
                  onClick={handleContinueFromTriage}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <span>
                    {(preview?.conflicts.length ?? 0) > 0
                      ? `Resolve ${preview!.conflicts.length} Conflict${preview!.conflicts.length === 1 ? '' : 's'}`
                      : `${
                          targetRepertoire
                            ? 'Merge into Repertoire'
                            : `Create ${effectiveSide === 'white' ? 'White' : 'Black'} Repertoire`
                        } (+${preview?.newPositionsCount ?? 0} nodes)`}
                  </span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  data-testid="conflicts-back-btn"
                  onClick={() => setStep(2)}
                  className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium text-neutral-300 ring-1 ring-white/15 hover:bg-white/10"
                >
                  <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Back to Triage</span>
                </button>
                <button
                  type="button"
                  data-testid="conflicts-apply-btn"
                  disabled={!allConflictsResolved}
                  onClick={runFinalMerge}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Apply Resolutions &amp; Merge</span>
                </button>
              </>
            )}
          </footer>
        )}
      </section>
    </div>
  );
}

export function StudyImportModal(props: StudyImportModalProps) {
  if (!props.open) return null;
  // Mounted fresh on every open. No key on the active repertoire: importing into a new one makes that the active
  // one, and the dialog still has its summary to show.
  return <StudyImportDialog {...props} />;
}

export type { StudyImportApplyResult, RepertoireNode };
export default StudyImportModal;
