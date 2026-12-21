import { Eye, EyeOff, Layers, Play, X } from 'lucide-react';
import { useEffect, useMemo } from 'react';
import { clsx } from 'clsx';
import { formatCp, pvToSan, uciToSan, applyUci } from '../board/chessUtils';
import { HIGHLIGHT_CLASS, HIGHLIGHT_LABEL } from '../board/shapes';
import type { SquareHighlightKind } from '../board/shapes';
import type { MoveDiffResult } from '../../core/types';

export interface MoveDiffDrawerProps {
  open: boolean;
  onClose: () => void;
  /** Position before the user's move (4- or 6-field FEN); used to render PVs in SAN. */
  fen: string;
  loading?: boolean;
  error?: string | null;
  diff: MoveDiffResult | null;
  /** Whether the 4-ply square-diff overlay is drawn on the board. Defaults to `true`. */
  showSquareOverlay?: boolean;
  /** Toggle callback for the 4-ply square-diff overlay. */
  onToggleSquareOverlay?: (next: boolean) => void;
  /** Optional callback to preview either the user refutation PV or book PV on the Sandbox board. */
  onPreviewLine?: (uciMoves: string[]) => void;
}

/** Beyond this one side is simply winning (or mating), and the exact number means nothing. */
const DECISIVE_GAP_CP = 1000;

function formatPawnGap(cp: number): string {
  return cp > DECISIVE_GAP_CP ? 'more than 10' : (cp / 100).toFixed(2);
}

function formatDiffEval(cp: number, mate?: number): string {
  if (mate !== undefined) {
    if (mate === 0) return '#';
    return `${mate > 0 ? '+' : '-'}M${Math.abs(mate)}`;
  }
  return formatCp(cp);
}

const LEGEND: SquareHighlightKind[] = ['gained-control', 'lost-control', 'opponent-outpost', 'material-lost'];

/**
 * "Why was my move bad?" panel. Bottom sheet on mobile (sits above the thumb action bar),
 * right-hand side drawer on desktop. Purely presentational: the board overlay (red/green
 * arrows + square diffs) is drawn by `DrillArena` from the same `diff`.
 */
export function MoveDiffDrawer({
  open,
  onClose,
  fen,
  loading,
  error,
  diff,
  showSquareOverlay = true,
  onToggleSquareOverlay,
  onPreviewLine,
}: MoveDiffDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== 'Escape') return;
      if (typeof document !== 'undefined' && document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const view = useMemo(() => {
    if (!diff) return null;
    const afterUser = applyUci(fen, diff.userMoveUci);
    const afterBook = applyUci(fen, diff.bookMoveUci);
    return {
      userSan: uciToSan(fen, diff.userMoveUci),
      bookSan: uciToSan(fen, diff.bookMoveUci),
      refutationSan: diff.refutationSan || diff.refutationMoveUci,
      userLine: afterUser ? pvToSan(afterUser, diff.userPv) : diff.userPv,
      bookLine: afterBook ? pvToSan(afterBook, diff.bookPv) : diff.bookPv,
    };
  }, [diff, fen]);

  if (!open) return null;

  return (
    <aside
      role="dialog"
      aria-label="Why was my move bad?"
      data-testid="move-diff-drawer"
      className={clsx(
        'fixed z-40 overflow-y-auto bg-neutral-900 text-neutral-100 shadow-2xl ring-1 ring-white/10',
        // mobile: bottom sheet above the action bar and the tab bar
        'inset-x-0 bottom-32 max-h-[50vh] rounded-t-2xl',
        // desktop: right-hand drawer
        'lg:inset-x-auto lg:bottom-0 lg:right-0 lg:top-0 lg:max-h-none lg:w-96 lg:rounded-none',
      )}
    >
      <header className="sticky top-0 flex items-center justify-between border-b border-white/10 bg-neutral-900 px-4 py-3">
        <h2 className="text-base font-semibold">Why was my move bad?</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="rounded-full p-2 hover:bg-white/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-400"
        >
          <X className="h-5 w-5" />
        </button>
      </header>

      <div className="space-y-4 p-4 text-sm">
        {loading && (
          <p role="status" className="animate-pulse text-neutral-300">
            Analysing both lines with Stockfish (4 plies)…
          </p>
        )}
        {error && !loading && (
          <p role="alert" className="rounded-lg bg-red-950/60 p-3 text-red-200">
            {error}
          </p>
        )}

        {diff && view && !loading && (
          <>
            <section className="grid grid-cols-2 gap-3" aria-label="Evaluation">
              <div className="rounded-lg bg-red-950/50 p-3 ring-1 ring-red-400/30">
                <div className="text-xs uppercase tracking-wide text-red-300">Your move</div>
                <div className="text-lg font-semibold">{view.userSan}</div>
                <div className="font-mono text-red-200" data-testid="user-eval">
                  {formatDiffEval(diff.userEvalCp, diff.userMate)}
                </div>
              </div>
              <div className="rounded-lg bg-emerald-950/50 p-3 ring-1 ring-emerald-400/30">
                <div className="text-xs uppercase tracking-wide text-emerald-300">Book move</div>
                <div className="text-lg font-semibold">{view.bookSan}</div>
                <div className="font-mono text-emerald-200" data-testid="book-eval">
                  {formatDiffEval(diff.bookEvalCp, diff.bookMate)}
                </div>
              </div>
            </section>

            {diff.evalDeltaCp > 0 ? (
              <p data-testid="eval-delta">
                The book move is{' '}
                <strong className="text-emerald-300">{formatPawnGap(diff.evalDeltaCp)}</strong> pawns better
                for you.
              </p>
            ) : (
              <p data-testid="eval-delta" className="rounded-lg bg-sky-950/50 p-3 text-sky-100 ring-1 ring-sky-400/30">
                {diff.evalDeltaCp === 0 ? (
                  <>Stockfish rates both moves the same.</>
                ) : (
                  <>
                    Stockfish rates your move{' '}
                    <strong className="text-sky-300">{formatPawnGap(-diff.evalDeltaCp)}</strong> pawns better
                    than the book move.
                  </>
                )}{' '}
                It isn&apos;t a mistake, just not the line in your repertoire.
              </p>
            )}

            <p>
              <span className="mr-1 inline-block h-2.5 w-2.5 rounded-full bg-red-500" />
              Refutation: <strong>{view.refutationSan}</strong> — the opponent&apos;s best reply (red arrow). The
              board shows the position after {view.userSan}.
              <br />
              <span className="mr-1 inline-block h-2.5 w-2.5 rounded-full bg-emerald-500" />
              Book move (green arrow).
            </p>

            <section aria-label="Lines" className="space-y-2 font-mono text-xs">
              <div>
                <div className="mb-1 flex items-center justify-between gap-2 font-sans text-neutral-400">
                  <span>After {view.userSan} (4-ply refutation)</span>
                  {onPreviewLine && diff.userPv.length > 0 && (
                    <button
                      type="button"
                      data-testid="preview-user-pv-btn"
                      onClick={() => onPreviewLine([diff.userMoveUci, ...diff.userPv.slice(0, 4)])}
                      className="inline-flex items-center gap-1 rounded bg-red-500/15 px-2 py-0.5 text-[11px] font-medium text-red-200 ring-1 ring-red-400/35 hover:bg-red-500/25"
                    >
                      <Play className="h-2.5 w-2.5" aria-hidden="true" />
                      Step line
                    </button>
                  )}
                </div>
                <div className="rounded bg-black/30 p-2" data-testid="user-line">{view.userLine.join(' ') || '—'}</div>
              </div>
              <div>
                <div className="mb-1 flex items-center justify-between gap-2 font-sans text-neutral-400">
                  <span>After {view.bookSan} (4-ply book line)</span>
                  {onPreviewLine && diff.bookPv.length > 0 && (
                    <button
                      type="button"
                      data-testid="preview-book-pv-btn"
                      onClick={() => onPreviewLine([diff.bookMoveUci, ...diff.bookPv.slice(0, 4)])}
                      className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-200 ring-1 ring-emerald-400/35 hover:bg-emerald-500/25"
                    >
                      <Play className="h-2.5 w-2.5" aria-hidden="true" />
                      Step line
                    </button>
                  )}
                </div>
                <div className="rounded bg-black/30 p-2" data-testid="book-line">{view.bookLine.join(' ') || '—'}</div>
              </div>
            </section>

            {diff.summaryDiffs.length > 0 && (
              <ul className="list-disc space-y-1 pl-5" aria-label="Summary">
                {diff.summaryDiffs.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            )}

            <section
              aria-label="Square legend"
              className="space-y-2 rounded-xl bg-neutral-950/80 p-3 ring-1 ring-white/10"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-neutral-200">
                  <Layers className="h-3.5 w-3.5 text-violet-300" aria-hidden="true" />
                  <span>4-Ply Square-Diff Overlay ({diff.squareDiffs.length})</span>
                </div>
                {onToggleSquareOverlay && (
                  <button
                    type="button"
                    data-testid="toggle-square-diff-overlay"
                    aria-pressed={showSquareOverlay}
                    onClick={() => onToggleSquareOverlay(!showSquareOverlay)}
                    className={clsx(
                      'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold ring-1 transition',
                      showSquareOverlay
                        ? 'bg-violet-600/25 text-violet-100 ring-violet-400/50'
                        : 'bg-white/5 text-neutral-400 ring-white/10 hover:bg-white/10 hover:text-neutral-200',
                    )}
                  >
                    {showSquareOverlay ? (
                      <>
                        <Eye className="h-3 w-3" aria-hidden="true" />
                        <span>Overlay ON</span>
                      </>
                    ) : (
                      <>
                        <EyeOff className="h-3 w-3" aria-hidden="true" />
                        <span>Overlay OFF</span>
                      </>
                    )}
                  </button>
                )}
              </div>
              <div className="grid grid-cols-1 gap-1.5">
                {LEGEND.map((k) => {
                  const count = diff.squareDiffs.filter((d) => d.status === k).length;
                  return (
                    <div key={k} className="flex items-center justify-between gap-2 text-xs text-neutral-300">
                      <div className="flex items-center gap-2">
                        <span
                          className={clsx(
                            'inline-block h-4 w-4 rounded-sm',
                            HIGHLIGHT_CLASS[k].replace('animate-pulse', ''),
                          )}
                        />
                        <span>{HIGHLIGHT_LABEL[k]}</span>
                      </div>
                      {count > 0 && (
                        <span className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-neutral-300">
                          {count}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          </>
        )}
      </div>
    </aside>
  );
}

export default MoveDiffDrawer;
