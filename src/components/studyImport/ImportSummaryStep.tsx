import { CheckCircle2, GitMerge, Play, Scissors, ShieldCheck, Sparkles } from 'lucide-react';
import type { StudyImportApplyResult } from '../../hooks/useStudyImporter';

export interface ImportSummaryStepProps {
  result: StudyImportApplyResult;
  onStartDrillingNewLines: () => void;
  onExploreTree: () => void;
}

export function ImportSummaryStep({
  result,
  onStartDrillingNewLines,
  onExploreTree,
}: ImportSummaryStepProps) {
  const {
    repertoire,
    newCardsQueuedCount,
    newPositionsCount,
    transpositionMergesCount,
    conflictsResolvedCount,
    prunedBranchesCount,
    preservedFsrsCardsCount,
    droppedReviewedCardsCount = 0,
  } = result;

  return (
    <div className="space-y-5" data-testid="import-summary-step">
      <div className="flex items-start gap-3 rounded-2xl bg-emerald-950/35 p-4 ring-1 ring-emerald-400/40">
        <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-emerald-400" aria-hidden="true" />
        <div className="space-y-1">
          <h3 className="text-base font-bold text-emerald-100">
            Imported into &ldquo;{repertoire.name}&rdquo;
          </h3>
          <p className="text-xs text-neutral-300" data-testid="summary-fsrs-note">
            {droppedReviewedCardsCount > 0
              ? `Repertoire saved to IndexedDB. ${droppedReviewedCardsCount} reviewed FSRS card${droppedReviewedCardsCount === 1 ? '' : 's'} on replaced branches ${droppedReviewedCardsCount === 1 ? 'was' : 'were'} removed; all other pre-existing FSRS cards stayed untouched.`
              : 'Repertoire saved to IndexedDB with 4-field normalized FEN keys. Every pre-existing FSRS review card remained completely untouched.'}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
        <MetricCard
          testId="summary-new-cards"
          label="New Cards Queued"
          value={newCardsQueuedCount}
          accent="text-emerald-300"
          icon={<Sparkles className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />}
        />
        <MetricCard
          testId="summary-new-positions"
          label="New Positions"
          value={newPositionsCount}
          accent="text-white"
        />
        <MetricCard
          testId="summary-transpositions"
          label="Transpositions Unified"
          value={transpositionMergesCount}
          accent="text-purple-300"
          icon={<GitMerge className="h-3.5 w-3.5 text-purple-400" aria-hidden="true" />}
        />
        <MetricCard
          testId="summary-conflicts-resolved"
          label="Conflicts Resolved"
          value={conflictsResolvedCount}
          accent="text-amber-300"
        />
        <MetricCard
          testId="summary-pruned-branches"
          label="Branches Pruned"
          value={prunedBranchesCount}
          accent="text-neutral-300"
          icon={<Scissors className="h-3.5 w-3.5 text-neutral-400" aria-hidden="true" />}
        />
        <MetricCard
          testId="summary-fsrs-preserved"
          label="FSRS Cards Preserved"
          value={preservedFsrsCardsCount}
          accent="text-sky-300"
          icon={<ShieldCheck className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />}
        />
      </div>

      <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-center sm:justify-end">
        <button
          type="button"
          data-testid="summary-explore-tree-btn"
          onClick={onExploreTree}
          className="inline-flex items-center justify-center rounded-xl bg-white/10 px-4 py-2.5 text-xs font-semibold text-neutral-100 ring-1 ring-white/15 transition hover:bg-white/15"
        >
          Explore in Variation Tree
        </button>
        <button
          type="button"
          data-testid="start-drilling-new-lines-btn"
          onClick={onStartDrillingNewLines}
          className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 py-2.5 text-xs font-semibold text-white shadow-sm transition hover:bg-emerald-500"
        >
          <Play className="h-3.5 w-3.5" aria-hidden="true" />
          <span>
            {newCardsQueuedCount > 0
              ? `Start Drilling New Lines (${newCardsQueuedCount})`
              : 'Start Drilling Repertoire'}
          </span>
        </button>
      </div>
    </div>
  );
}

function MetricCard({
  label,
  value,
  accent,
  icon,
  testId,
}: {
  label: string;
  value: number;
  accent: string;
  icon?: React.ReactNode;
  testId: string;
}) {
  return (
    <div className="rounded-xl bg-neutral-950 p-3 ring-1 ring-white/10" data-testid={testId}>
      <div className="flex items-center gap-1.5 text-[11px] text-neutral-400">
        {icon}
        <span>{label}</span>
      </div>
      <div className={`mt-1 font-mono text-xl font-bold tabular-nums ${accent}`}>
        {value.toLocaleString()}
      </div>
    </div>
  );
}
