import { clsx } from 'clsx';
import {
  AlertTriangle,
  CheckSquare,
  Filter,
  GitMerge,
  Layers,
  Scissors,
  ShieldCheck,
  Shuffle,
  SlidersHorizontal,
} from 'lucide-react';
import type {
  ParsedStudy,
  ParsedStudyChapter,
  StudyImportOptions,
  StudyMergePreview,
} from '../../types/contracts';

export interface ChapterTriageStepProps {
  study: ParsedStudy;
  options: StudyImportOptions;
  preview: StudyMergePreview;
  onChangeOptions: (updater: (prev: StudyImportOptions) => StudyImportOptions) => void;
}

export function ChapterTriageStep({
  study,
  options,
  preview,
  onChangeOptions,
}: ChapterTriageStepProps) {
  const selectedSet = new Set(options.selectedChapterIndices);
  const unlimitedDepth = options.maxPlyDepth === 0;
  const freqPruneEnabled = (options.minReachProbability ?? 0) > 0;
  const freqPrunePct = Math.round(((options.minReachProbability ?? 0.03) || 0.03) * 100);

  const toggleChapter = (chapter: ParsedStudyChapter) => {
    onChangeOptions((prev) => {
      const next = new Set(prev.selectedChapterIndices);
      if (next.has(chapter.chapterIndex)) {
        next.delete(chapter.chapterIndex);
      } else {
        next.add(chapter.chapterIndex);
      }
      // If user explicitly checks a custom-FEN or model-game chapter, honor their override cleanly
      return {
        ...prev,
        selectedChapterIndices: [...next].sort((a, b) => a - b),
        includeCustomStartFens:
          !prev.includeCustomStartFens && chapter.isCustomStartFen && next.has(chapter.chapterIndex)
            ? true
            : prev.includeCustomStartFens,
        stripModelGames:
          prev.stripModelGames && chapter.likelyModelGame && next.has(chapter.chapterIndex)
            ? false
            : prev.stripModelGames,
      };
    });
  };

  const handleSelectAllTheory = () => {
    onChangeOptions((prev) => ({
      ...prev,
      stripModelGames: true,
      selectedChapterIndices: study.chapters
        .filter(
          (ch) =>
            !ch.likelyModelGame &&
            !ch.likelyIntroOnly &&
            (prev.includeCustomStartFens || !ch.isCustomStartFen),
        )
        .map((ch) => ch.chapterIndex),
    }));
  };

  const handleUncheckModelGames = () => {
    onChangeOptions((prev) => ({
      ...prev,
      stripModelGames: true,
      selectedChapterIndices: prev.selectedChapterIndices.filter((idx) => {
        const ch = study.chapters.find((c) => c.chapterIndex === idx);
        return ch ? !ch.likelyModelGame : false;
      }),
    }));
  };

  const handleInvert = () => {
    onChangeOptions((prev) => {
      const cur = new Set(prev.selectedChapterIndices);
      const inverted = study.chapters
        .filter((ch) => !cur.has(ch.chapterIndex))
        .map((ch) => ch.chapterIndex);
      const hasCustom = inverted.some((idx) => study.chapters[idx]?.isCustomStartFen);
      const hasModel = inverted.some((idx) => study.chapters[idx]?.likelyModelGame);
      return {
        ...prev,
        selectedChapterIndices: inverted,
        includeCustomStartFens: prev.includeCustomStartFens || hasCustom,
        stripModelGames: hasModel ? false : prev.stripModelGames,
      };
    });
  };

  const handleToggleIncludeCustomFen = (checked: boolean) => {
    onChangeOptions((prev) => {
      const nextIndices = checked
        ? prev.selectedChapterIndices
        : prev.selectedChapterIndices.filter((idx) => !study.chapters[idx]?.isCustomStartFen);
      return {
        ...prev,
        includeCustomStartFens: checked,
        selectedChapterIndices: nextIndices,
      };
    });
  };

  const effectiveSelectedCount = options.selectedChapterIndices.filter((idx) => {
    const ch = study.chapters.find((c) => c.chapterIndex === idx);
    if (!ch) return false;
    if (!options.includeCustomStartFens && ch.isCustomStartFen) return false;
    if (options.stripModelGames && ch.likelyModelGame) return false;
    return true;
  }).length;

  return (
    <div className="space-y-4" data-testid="chapter-triage-step">
      {/* Live Summary Pill Bar */}
      <div
        data-testid="triage-summary-pills"
        className="flex flex-wrap items-center gap-2 rounded-xl bg-neutral-950/90 px-3.5 py-2.5 text-xs ring-1 ring-white/10"
      >
        <span className="inline-flex items-center gap-1.5 rounded-full bg-violet-500/20 px-2.5 py-1 font-semibold text-violet-200 ring-1 ring-violet-400/40">
          <Layers className="h-3.5 w-3.5" aria-hidden="true" />
          <span data-testid="triage-selected-count">
            {effectiveSelectedCount} / {study.chapters.length} chapters
          </span>
        </span>
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-1 font-medium text-emerald-200 ring-1 ring-emerald-400/30">
          <span data-testid="triage-new-nodes">+{preview.newPositionsCount} nodes</span>
        </span>
        <span className="inline-flex items-center gap-1 rounded-full bg-purple-500/15 px-2.5 py-1 font-medium text-purple-200 ring-1 ring-purple-400/30">
          <GitMerge className="h-3 w-3" aria-hidden="true" />
          <span data-testid="triage-transpositions">{preview.transpositionMergesCount} merged</span>
        </span>
        <span className="inline-flex items-center gap-1 rounded-full bg-white/5 px-2.5 py-1 font-medium text-neutral-300 ring-1 ring-white/10">
          <Scissors className="h-3 w-3 text-neutral-400" aria-hidden="true" />
          <span data-testid="triage-pruned">{preview.prunedBranchesCount} pruned</span>
        </span>
        <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2.5 py-1 font-medium text-sky-200 ring-1 ring-sky-400/30">
          <ShieldCheck className="h-3 w-3" aria-hidden="true" />
          <span data-testid="triage-fsrs-preserved">{preview.preservedFsrsCardsCount} FSRS safe</span>
        </span>
        {preview.conflicts.length > 0 && (
          <span
            data-testid="triage-conflicts-badge"
            className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2.5 py-1 font-semibold text-amber-200 ring-1 ring-amber-400/50"
          >
            <AlertTriangle className="h-3 w-3" aria-hidden="true" />
            <span>
              {preview.conflicts.length} conflict{preview.conflicts.length === 1 ? '' : 's'}
            </span>
          </span>
        )}
      </div>

      {/* Inline Anti-Bloat Pruner Controls */}
      <section
        aria-label="Anti-bloat pruner controls"
        className="grid grid-cols-1 gap-3 rounded-xl bg-neutral-950/75 p-3.5 ring-1 ring-white/10 lg:grid-cols-3"
      >
        {/* Max Ply Depth */}
        <div className="space-y-1.5 rounded-lg bg-neutral-900/80 p-2.5 ring-1 ring-white/10">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-neutral-200">
              <SlidersHorizontal className="h-3.5 w-3.5 text-violet-300" aria-hidden="true" />
              <span>Max Depth</span>
            </span>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-neutral-300">
              <input
                type="checkbox"
                data-testid="triage-unlimited-depth-toggle"
                checked={unlimitedDepth}
                onChange={(e) =>
                  onChangeOptions((prev) => ({
                    ...prev,
                    maxPlyDepth: e.target.checked ? 0 : 22,
                  }))
                }
                className="h-3.5 w-3.5 accent-violet-500"
              />
              <span>Unlimited</span>
            </label>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="range"
              min={6}
              max={40}
              step={2}
              disabled={unlimitedDepth}
              aria-label="Max ply depth"
              data-testid="triage-max-depth-slider"
              value={unlimitedDepth ? 40 : options.maxPlyDepth}
              onChange={(e) =>
                onChangeOptions((prev) => ({ ...prev, maxPlyDepth: Number(e.target.value) }))
              }
              className="w-full accent-violet-500 disabled:opacity-40"
            />
            <span
              data-testid="triage-max-depth-value"
              className="shrink-0 font-mono text-[11px] font-semibold text-violet-200"
            >
              {unlimitedDepth
                ? '∞'
                : `${options.maxPlyDepth}p (${Math.ceil(options.maxPlyDepth / 2)}m)`}
            </span>
          </div>
        </div>

        {/* Custom FEN Toggle */}
        <label className="flex cursor-pointer flex-col justify-between gap-1.5 rounded-lg bg-neutral-900/80 p-2.5 ring-1 ring-white/10">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-neutral-200">Include Custom-FEN Chapters</span>
            <input
              type="checkbox"
              role="switch"
              data-testid="triage-custom-fen-toggle"
              checked={options.includeCustomStartFens}
              onChange={(e) => handleToggleIncludeCustomFen(e.target.checked)}
              className="h-4 w-4 accent-violet-500"
            />
          </div>
          <p className="text-[11px] leading-snug text-neutral-400">
            Default OFF. Skips disconnected endgame / tactical puzzle chapters with non-standard start FENs.
          </p>
        </label>

        {/* Optional Frequency Pruner */}
        <div className="space-y-1.5 rounded-lg bg-neutral-900/80 p-2.5 ring-1 ring-white/10">
          <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-neutral-200">
              <Filter className="h-3.5 w-3.5 text-amber-300" aria-hidden="true" />
              <span>Frequency Prune</span>
            </span>
            <input
              type="checkbox"
              role="switch"
              data-testid="triage-freq-prune-toggle"
              checked={freqPruneEnabled}
              onChange={(e) =>
                onChangeOptions((prev) => ({
                  ...prev,
                  minReachProbability: e.target.checked ? 0.03 : undefined,
                }))
              }
              className="h-4 w-4 accent-amber-500"
            />
          </label>
          <div className="flex items-center gap-2">
            <input
              type="range"
              min={1}
              max={20}
              step={1}
              disabled={!freqPruneEnabled}
              aria-label="Minimum branch reach probability percent"
              data-testid="triage-freq-prune-slider"
              value={freqPrunePct}
              onChange={(e) =>
                onChangeOptions((prev) => ({
                  ...prev,
                  minReachProbability: Number(e.target.value) / 100,
                }))
              }
              className="w-full accent-amber-500 disabled:opacity-35"
            />
            <span className="shrink-0 font-mono text-[11px] text-amber-200">
              {freqPruneEnabled ? `≥ ${freqPrunePct}%` : 'OFF'}
            </span>
          </div>
        </div>
      </section>

      {/* Quick Triage Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="triage-select-theory-btn"
            onClick={handleSelectAllTheory}
            className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600/25 px-2.5 py-1.5 text-xs font-semibold text-violet-100 ring-1 ring-violet-400/40 transition hover:bg-violet-600/35"
          >
            <CheckSquare className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Select All Theory</span>
          </button>
          <button
            type="button"
            data-testid="triage-uncheck-models-btn"
            onClick={handleUncheckModelGames}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white/5 px-2.5 py-1.5 text-xs font-medium text-neutral-200 ring-1 ring-white/10 transition hover:bg-white/10"
          >
            <Scissors className="h-3.5 w-3.5 text-amber-300" aria-hidden="true" />
            <span>Uncheck Model Games</span>
          </button>
          <button
            type="button"
            data-testid="triage-invert-btn"
            onClick={handleInvert}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white/5 px-2.5 py-1.5 text-xs font-medium text-neutral-200 ring-1 ring-white/10 transition hover:bg-white/10"
          >
            <Shuffle className="h-3.5 w-3.5 text-neutral-400" aria-hidden="true" />
            <span>Invert</span>
          </button>
        </div>

        <span className="font-mono text-[11px] text-neutral-400">
          Study: {study.studyId} · {study.chapters.length} chapters
        </span>
      </div>

      {/* Chapter Checklist Table (responsive without horizontal overflow) */}
      <div className="max-h-[320px] overflow-y-auto rounded-xl bg-neutral-950 ring-1 ring-white/10">
        <table className="w-full border-collapse text-left text-xs" data-testid="chapter-triage-table">
          <thead className="sticky top-0 z-10 border-b border-white/10 bg-neutral-900/95 text-[11px] uppercase tracking-wide text-neutral-400 backdrop-blur">
            <tr>
              <th className="w-9 px-2.5 py-2 text-center">Use</th>
              <th className="w-9 px-1.5 py-2">#</th>
              <th className="px-2 py-2">Chapter</th>
              <th className="hidden px-2 py-2 sm:table-cell">Side</th>
              <th className="px-2 py-2 text-right">Depth</th>
              <th className="hidden px-2.5 py-2 text-right sm:table-cell">Branches</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5">
            {study.chapters.map((ch) => {
              const checked = selectedSet.has(ch.chapterIndex);
              const excludedByCustomFlag = ch.isCustomStartFen && !options.includeCustomStartFens;
              const isFlagged = ch.likelyModelGame || ch.likelyIntroOnly || ch.isCustomStartFen;
              return (
                <tr
                  key={ch.chapterIndex}
                  data-testid={`chapter-row-${ch.chapterIndex}`}
                  onClick={() => toggleChapter(ch)}
                  className={clsx(
                    'cursor-pointer transition',
                    checked
                      ? 'bg-violet-500/[0.07] hover:bg-violet-500/[0.12]'
                      : 'opacity-70 hover:bg-white/[0.04] hover:opacity-100',
                    excludedByCustomFlag && 'opacity-50',
                  )}
                >
                  <td className="px-2.5 py-2 text-center" onClick={(e) => e.stopPropagation()}>
                    <label className="inline-flex min-w-[44px] cursor-pointer items-center justify-center lg:min-w-0">
                      <input
                        type="checkbox"
                        aria-label={`Select chapter ${ch.chapterIndex + 1}: ${ch.title}`}
                        data-testid={`chapter-checkbox-${ch.chapterIndex}`}
                        checked={checked}
                        onChange={() => toggleChapter(ch)}
                        className="h-3.5 w-3.5 cursor-pointer rounded accent-violet-500"
                      />
                    </label>
                  </td>
                  <td className="px-1.5 py-2 font-mono text-neutral-500">{ch.chapterIndex + 1}</td>
                  <td className="px-2 py-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={clsx(
                          'font-medium',
                          checked ? 'text-neutral-100' : 'text-neutral-400',
                        )}
                      >
                        {ch.title}
                      </span>
                      {ch.likelyModelGame && (
                        <span
                          data-testid={`chip-model-game-${ch.chapterIndex}`}
                          className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200 ring-1 ring-amber-400/40"
                        >
                          Model Game
                        </span>
                      )}
                      {ch.likelyIntroOnly && (
                        <span
                          data-testid={`chip-intro-only-${ch.chapterIndex}`}
                          className="rounded bg-neutral-700/70 px-1.5 py-0.5 text-[10px] font-semibold text-neutral-300 ring-1 ring-white/15"
                        >
                          Intro Only
                        </span>
                      )}
                      {ch.isCustomStartFen && (
                        <span
                          data-testid={`chip-custom-fen-${ch.chapterIndex}`}
                          className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-rose-200 ring-1 ring-rose-400/40"
                        >
                          Custom FEN
                        </span>
                      )}
                      {!isFlagged && (
                        <span className="hidden rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300 sm:inline">
                          Theory
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="hidden px-2 py-2 sm:table-cell">
                    <span
                      className={clsx(
                        'inline-flex rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase',
                        ch.orientation === 'white'
                          ? 'bg-neutral-100 text-neutral-950'
                          : 'bg-neutral-800 text-neutral-200 ring-1 ring-white/20',
                      )}
                    >
                      {ch.orientation === 'white' ? 'White' : 'Black'}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-2 py-2 text-right font-mono tabular-nums text-neutral-300">
                    {ch.maxDepthPly}p
                    <span className="hidden text-neutral-500 sm:inline">
                      {' '}
                      / {Math.ceil(ch.maxDepthPly / 2)}m
                    </span>
                  </td>
                  <td className="hidden px-2.5 py-2 text-right font-mono tabular-nums text-neutral-300 sm:table-cell">
                    {ch.branchCount}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
