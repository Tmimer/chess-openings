import { useEffect, useMemo, useState } from 'react';
import { clsx } from 'clsx';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  GitFork,
  Scale,
  Shield,
  Sparkles,
} from 'lucide-react';
import type { DrawShape } from 'chessground/draw';
import type { NormalizedFen, PersonalBook, Repertoire } from '../../core/types';
import type { RepertoireConflict } from '../../types/contracts';
import { ChessgroundBoard } from '../board/ChessgroundBoard';
import { toFullFen } from '../board/chessUtils';
import { uciToArrow } from '../board/shapes';
import { conflictKey, sideToColor } from '../../hooks/useStudyImporter';

export interface ConflictResolverStepProps {
  conflicts: RepertoireConflict[];
  existingRepertoire: Repertoire | null;
  personalBook?: PersonalBook | null;
  onResolveOne: (conflict: RepertoireConflict, resolution: NonNullable<RepertoireConflict['resolution']>) => void;
  onResolveAll: (resolution: NonNullable<RepertoireConflict['resolution']>) => void;
  onConfirmComplete?: () => void;
}

const isTyping = (target: EventTarget | null): boolean => {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable === true;
};

export function ConflictResolverStep({
  conflicts,
  existingRepertoire,
  personalBook,
  onResolveOne,
  onResolveAll,
  onConfirmComplete,
}: ConflictResolverStepProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const safeIndex = Math.min(activeIndex, Math.max(0, conflicts.length - 1));
  const current = conflicts[safeIndex];

  const resolvedCount = useMemo(
    () => conflicts.filter((c) => Boolean(c.resolution)).length,
    [conflicts],
  );
  const allResolved = resolvedCount === conflicts.length && conflicts.length > 0;

  // Keyboard shortcuts: 1 / 2 / 3 to resolve current conflict, arrows to navigate, Enter to advance/finish
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      if (!current) return;

      if (e.key === '1') {
        e.preventDefault();
        onResolveOne(current, 'keep_existing');
      } else if (e.key === '2') {
        e.preventDefault();
        onResolveOne(current, 'use_incoming');
      } else if (e.key === '3') {
        e.preventDefault();
        onResolveOne(current, 'keep_both');
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((idx) => Math.min(conflicts.length - 1, idx + 1));
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((idx) => Math.max(0, idx - 1));
      } else if (e.key === 'Enter') {
        const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
        if (tag === 'button') return;
        e.preventDefault();
        const nextUnresolved = conflicts.findIndex(
          (c, i) => i > safeIndex && !c.resolution,
        );
        if (nextUnresolved >= 0) {
          setActiveIndex(nextUnresolved);
        } else if (safeIndex < conflicts.length - 1) {
          setActiveIndex(safeIndex + 1);
        } else if (allResolved && onConfirmComplete) {
          onConfirmComplete();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [current, conflicts, safeIndex, allResolved, onResolveOne, onConfirmComplete]);

  const boardShapes = useMemo<DrawShape[]>(() => {
    if (!current) return [];
    const existingArrow = uciToArrow(current.existingMoveUci, 'blue');
    const incomingArrow = uciToArrow(current.incomingMoveUci, 'yellow');
    return [existingArrow, incomingArrow].filter((s): s is DrawShape => s !== null);
  }, [current]);

  if (!current) {
    return (
      <div className="rounded-xl bg-emerald-950/30 p-4 text-xs text-emerald-200 ring-1 ring-emerald-400/30">
        No repertoire conflicts detected. Ready to merge cleanly.
      </div>
    );
  }

  const existingNode = existingRepertoire?.nodes[current.fen as NormalizedFen];
  const existingEdge = existingNode?.edges.find((e) => e.uci === current.existingMoveUci);
  const personalNode = personalBook?.nodes[current.fen as NormalizedFen];
  const existingPersonal = personalNode?.playerMoves[current.existingMoveUci];
  const incomingPersonal = personalNode?.playerMoves[current.incomingMoveUci];

  const handleChooseAndAdvance = (res: NonNullable<RepertoireConflict['resolution']>) => {
    onResolveOne(current, res);
    if (safeIndex < conflicts.length - 1) {
      setActiveIndex(safeIndex + 1);
    }
  };

  return (
    <div className="space-y-4" data-testid="conflict-resolver-step">
      {/* Top Status + Bulk Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-neutral-950/90 px-3.5 py-2.5 ring-1 ring-amber-400/30">
        <div className="flex items-center gap-2 text-xs">
          <Scale className="h-4 w-4 text-amber-300" aria-hidden="true" />
          <span className="font-semibold text-amber-100" data-testid="conflict-progress-text">
            Conflict {safeIndex + 1} of {conflicts.length}
          </span>
          <span className="rounded-full bg-white/5 px-2 py-0.5 font-mono text-[11px] text-neutral-300">
            {resolvedCount}/{conflicts.length} resolved
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="bulk-keep-mine-btn"
            onClick={() => onResolveAll('keep_existing')}
            className="rounded-lg bg-sky-500/15 px-2.5 py-1 text-[11px] font-semibold text-sky-200 ring-1 ring-sky-400/35 transition hover:bg-sky-500/25"
          >
            Keep All Mine
          </button>
          <button
            type="button"
            data-testid="bulk-prefer-study-btn"
            onClick={() => onResolveAll('use_incoming')}
            className="rounded-lg bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-200 ring-1 ring-amber-400/35 transition hover:bg-amber-500/25"
          >
            Prefer Study
          </button>
          <button
            type="button"
            data-testid="bulk-keep-both-btn"
            onClick={() => onResolveAll('keep_both')}
            className="rounded-lg bg-white/5 px-2.5 py-1 text-[11px] font-medium text-neutral-200 ring-1 ring-white/15 transition hover:bg-white/10"
          >
            Keep All Both
          </button>
        </div>
      </div>

      {/* Main Split: Compact Mini-Board | Side-by-Side Move Diff & Resolution */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left: Compact Mini-Board + Legend + Step Controls */}
        <div className="flex flex-col items-center gap-2.5 rounded-xl bg-neutral-950/80 p-3 ring-1 ring-white/10 lg:col-span-5">
          <div className="w-full max-w-[260px]" data-testid="conflict-mini-board">
            <ChessgroundBoard
              fen={toFullFen(current.fen)}
              orientation={sideToColor(current.repertoireSide)}
              shapes={boardShapes}
              className="rounded-lg shadow-lg"
            />
          </div>

          <div className="flex flex-wrap items-center justify-center gap-3 text-[11px]">
            <span className="inline-flex items-center gap-1.5 text-sky-200">
              <span className="h-2.5 w-2.5 rounded-full bg-sky-500" />
              Existing: <strong className="font-mono">{current.existingMoveSan}</strong>
            </span>
            <span className="inline-flex items-center gap-1.5 text-amber-200">
              <span className="h-2.5 w-2.5 rounded-full bg-amber-400" />
              Study: <strong className="font-mono">{current.incomingMoveSan}</strong>
            </span>
          </div>

          <div className="flex w-full items-center justify-between gap-2 border-t border-white/10 pt-2">
            <button
              type="button"
              disabled={safeIndex === 0}
              onClick={() => setActiveIndex((i) => Math.max(0, i - 1))}
              className="inline-flex items-center gap-1 rounded-lg bg-white/5 px-2.5 py-1 text-xs text-neutral-200 ring-1 ring-white/10 hover:bg-white/10 disabled:opacity-35"
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              Prev
            </button>
            <span className="truncate font-mono text-[10px] text-neutral-500" title={current.fen}>
              {current.fen.split(' ')[0]}
            </span>
            <button
              type="button"
              disabled={safeIndex >= conflicts.length - 1}
              onClick={() => setActiveIndex((i) => Math.min(conflicts.length - 1, i + 1))}
              className="inline-flex items-center gap-1 rounded-lg bg-white/5 px-2.5 py-1 text-xs text-neutral-200 ring-1 ring-white/10 hover:bg-white/10 disabled:opacity-35"
            >
              Next
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Right: Move Comparison + Choice Buttons + Queue */}
        <div className="flex flex-col justify-between gap-3 lg:col-span-7">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {/* Existing Repertoire Move Card */}
            <div
              data-testid="conflict-existing-card"
              className={clsx(
                'space-y-1.5 rounded-xl p-3 ring-1 transition',
                current.resolution === 'keep_existing'
                  ? 'bg-sky-950/50 ring-sky-400/70'
                  : 'bg-neutral-950/90 ring-sky-400/25',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-sky-300">
                  Your Existing Move
                </span>
                <span className="rounded bg-sky-500/20 px-1.5 py-0.5 font-mono text-[10px] text-sky-200">
                  Blue arrow
                </span>
              </div>
              <div className="flex items-baseline gap-2">
                <span className="font-mono text-xl font-bold text-white">
                  {current.existingMoveSan}
                </span>
                <span className="font-mono text-[11px] text-neutral-500">
                  {current.existingMoveUci}
                </span>
              </div>
              {existingEdge?.comment && (
                <p className="rounded bg-black/30 p-2 text-[11px] italic text-neutral-300">
                  {existingEdge.comment}
                </p>
              )}
              <div className="flex flex-wrap gap-1.5 pt-1 text-[11px] text-neutral-300">
                {existingEdge?.winRate !== undefined && (
                  <span className="rounded bg-white/5 px-1.5 py-0.5 font-mono">
                    Explorer {Math.round(existingEdge.winRate * 100)}% W
                  </span>
                )}
                {existingPersonal && existingPersonal.games > 0 && (
                  <span className="rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-violet-200">
                    You: {existingPersonal.games}g ·{' '}
                    {Math.round((existingPersonal.wins / existingPersonal.games) * 100)}% W
                  </span>
                )}
                {existingNode?.card && (
                  <span
                    className={clsx(
                      'rounded px-1.5 py-0.5 text-[10px]',
                      current.resolution === 'use_incoming'
                        ? 'bg-amber-500/20 text-amber-200'
                        : 'bg-emerald-500/15 text-emerald-200',
                    )}
                  >
                    {current.resolution === 'use_incoming'
                      ? `FSRS ${existingNode.card.stability.toFixed(1)}d here · replaced branch cards will be dropped`
                      : `FSRS ${existingNode.card.stability.toFixed(1)}d preserved`}
                  </span>
                )}
              </div>
            </div>

            {/* Incoming Study Move Card */}
            <div
              data-testid="conflict-incoming-card"
              className={clsx(
                'space-y-1.5 rounded-xl p-3 ring-1 transition',
                current.resolution === 'use_incoming'
                  ? 'bg-amber-950/50 ring-amber-400/70'
                  : 'bg-neutral-950/90 ring-amber-400/25',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                  Incoming Study Move
                </span>
                <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] text-amber-200">
                  Amber arrow
                </span>
              </div>
              <div className="flex items-baseline gap-2">
                <span className="font-mono text-xl font-bold text-white">
                  {current.incomingMoveSan}
                </span>
                <span className="font-mono text-[11px] text-neutral-500">
                  {current.incomingMoveUci}
                </span>
              </div>
              <div className="text-[11px] text-neutral-400">From: {current.chapterTitle}</div>
              {current.incomingComment && (
                <p
                  data-testid="conflict-incoming-comment"
                  className="rounded bg-black/30 p-2 text-[11px] italic text-neutral-200"
                >
                  {current.incomingComment}
                </p>
              )}
              {incomingPersonal && incomingPersonal.games > 0 && (
                <div className="pt-1 text-[11px]">
                  <span className="rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-violet-200">
                    You: {incomingPersonal.games}g ·{' '}
                    {Math.round((incomingPersonal.wins / incomingPersonal.games) * 100)}% W
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Per-Conflict Resolution Controls */}
          <div className="space-y-2">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <button
                type="button"
                data-testid="resolve-keep-mine-btn"
                aria-pressed={current.resolution === 'keep_existing'}
                onClick={() => handleChooseAndAdvance('keep_existing')}
                className={clsx(
                  'inline-flex items-center justify-center gap-1.5 rounded-xl px-3 py-2.5 text-xs font-semibold ring-1 transition',
                  current.resolution === 'keep_existing'
                    ? 'bg-sky-600 text-white ring-sky-300'
                    : 'bg-neutral-950 text-sky-200 ring-sky-400/35 hover:bg-sky-500/20',
                )}
              >
                <Shield className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Keep Mine</span>
                <kbd className="rounded bg-black/30 px-1 font-mono text-[10px]">1</kbd>
              </button>

              <button
                type="button"
                data-testid="resolve-use-study-btn"
                aria-pressed={current.resolution === 'use_incoming'}
                onClick={() => handleChooseAndAdvance('use_incoming')}
                className={clsx(
                  'inline-flex items-center justify-center gap-1.5 rounded-xl px-3 py-2.5 text-xs font-semibold ring-1 transition',
                  current.resolution === 'use_incoming'
                    ? 'bg-amber-600 text-white ring-amber-300'
                    : 'bg-neutral-950 text-amber-200 ring-amber-400/35 hover:bg-amber-500/20',
                )}
              >
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Use Study</span>
                <kbd className="rounded bg-black/30 px-1 font-mono text-[10px]">2</kbd>
              </button>

              <button
                type="button"
                data-testid="resolve-keep-both-btn"
                aria-pressed={current.resolution === 'keep_both'}
                onClick={() => handleChooseAndAdvance('keep_both')}
                className={clsx(
                  'inline-flex items-center justify-center gap-1.5 rounded-xl px-3 py-2.5 text-xs font-semibold ring-1 transition',
                  current.resolution === 'keep_both'
                    ? 'bg-violet-600 text-white ring-violet-300'
                    : 'bg-neutral-950 text-violet-200 ring-violet-400/35 hover:bg-violet-500/20',
                )}
              >
                <GitFork className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Keep Both</span>
                <kbd className="rounded bg-black/30 px-1 font-mono text-[10px]">3</kbd>
              </button>
            </div>

            <p className="hidden text-[11px] text-neutral-500 sm:block">
              Keys: <kbd className="font-mono">1</kbd> Keep Mine · <kbd className="font-mono">2</kbd>{' '}
              Use Study · <kbd className="font-mono">3</kbd> Keep Both (Sideline) ·{' '}
              <kbd className="font-mono">←/→</kbd> Navigate · <kbd className="font-mono">Enter</kbd>{' '}
              Next / Apply
            </p>
          </div>

          {/* Compact Conflict List */}
          {conflicts.length > 1 && (
            <div className="max-h-28 space-y-1 overflow-y-auto rounded-lg bg-neutral-950 p-2 ring-1 ring-white/10">
              {conflicts.map((c, idx) => (
                <button
                  key={conflictKey(c)}
                  type="button"
                  onClick={() => setActiveIndex(idx)}
                  className={clsx(
                    'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-[11px] transition',
                    idx === safeIndex
                      ? 'bg-violet-500/20 text-white ring-1 ring-violet-400/40'
                      : 'text-neutral-400 hover:bg-white/5 hover:text-neutral-200',
                  )}
                >
                  <span className="truncate">
                    #{idx + 1}{' '}
                    <strong className="font-mono text-sky-300">{c.existingMoveSan}</strong> vs{' '}
                    <strong className="font-mono text-amber-300">{c.incomingMoveSan}</strong> —{' '}
                    {c.chapterTitle}
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10px]">
                    {c.resolution ? (
                      <>
                        <CheckCircle2 className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                        <span className="text-emerald-300">
                          {c.resolution === 'keep_existing'
                            ? 'Mine'
                            : c.resolution === 'use_incoming'
                              ? 'Study'
                              : 'Both'}
                        </span>
                      </>
                    ) : (
                      <span className="text-amber-300">Pending</span>
                    )}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
