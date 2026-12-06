import { X } from 'lucide-react';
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
}

const LEGEND: SquareHighlightKind[] = ['gained-control', 'lost-control', 'opponent-outpost', 'material-lost'];

/**
 * "Why was my move bad?" panel. Bottom sheet on mobile (sits above the thumb action bar),
 * right-hand side drawer on desktop. Purely presentational: the board overlay (red/green
 * arrows + square diffs) is drawn by `DrillArena` from the same `diff`.
 */
export function MoveDiffDrawer({ open, onClose, fen, loading, error, diff }: MoveDiffDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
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

  return (
    <aside
      role="dialog"
      aria-label="Why was my move bad?"
      aria-hidden={!open}
      data-testid="move-diff-drawer"
      className={clsx(
        'fixed z-40 overflow-y-auto bg-neutral-900 text-neutral-100 shadow-2xl ring-1 ring-white/10 transition-transform duration-200',
        // mobile: bottom sheet above the action bar
        'inset-x-0 bottom-[4.5rem] max-h-[60vh] rounded-t-2xl',
        // desktop: right-hand drawer
        'lg:inset-x-auto lg:bottom-0 lg:right-0 lg:top-0 lg:max-h-none lg:w-96 lg:rounded-none',
        open
          ? 'visible translate-y-0 lg:translate-x-0'
          : 'invisible pointer-events-none translate-y-[120%] lg:translate-x-full lg:translate-y-0',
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
                  {formatCp(diff.userEvalCp)}
                </div>
              </div>
              <div className="rounded-lg bg-emerald-950/50 p-3 ring-1 ring-emerald-400/30">
                <div className="text-xs uppercase tracking-wide text-emerald-300">Book move</div>
                <div className="text-lg font-semibold">{view.bookSan}</div>
                <div className="font-mono text-emerald-200" data-testid="book-eval">
                  {formatCp(diff.bookEvalCp)}
                </div>
              </div>
            </section>

            {diff.evalDeltaCp > 0 ? (
              <p data-testid="eval-delta">
                The book move is{' '}
                <strong className="text-emerald-300">{(diff.evalDeltaCp / 100).toFixed(2)}</strong> pawns better
                for you.
              </p>
            ) : (
              <p data-testid="eval-delta" className="rounded-lg bg-sky-950/50 p-3 text-sky-100 ring-1 ring-sky-400/30">
                {diff.evalDeltaCp === 0 ? (
                  <>Stockfish rates both moves the same.</>
                ) : (
                  <>
                    Stockfish rates your move{' '}
                    <strong className="text-sky-300">{(-diff.evalDeltaCp / 100).toFixed(2)}</strong> pawns better
                    than the book move.
                  </>
                )}{' '}
                It isn&apos;t a mistake, just not the line in your repertoire.
              </p>
            )}

            <p>
              <span className="mr-1 inline-block h-2.5 w-2.5 rounded-full bg-red-500" />
              Refutation: <strong>{view.refutationSan}</strong> — the opponent&apos;s best reply to your move (red arrow).
              <br />
              <span className="mr-1 inline-block h-2.5 w-2.5 rounded-full bg-emerald-500" />
              Book move (green arrow).
            </p>

            <section aria-label="Lines" className="space-y-2 font-mono text-xs">
              <div>
                <div className="mb-0.5 font-sans text-neutral-400">After {view.userSan}</div>
                <div className="rounded bg-black/30 p-2" data-testid="user-line">{view.userLine.join(' ') || '—'}</div>
              </div>
              <div>
                <div className="mb-0.5 font-sans text-neutral-400">After {view.bookSan}</div>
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

            <section aria-label="Square legend" className="grid grid-cols-1 gap-1.5">
              {LEGEND.map((k) => (
                <div key={k} className="flex items-center gap-2 text-xs text-neutral-300">
                  <span className={clsx('inline-block h-4 w-4 rounded-sm', HIGHLIGHT_CLASS[k].replace('animate-pulse', ''))} />
                  {HIGHLIGHT_LABEL[k]}
                </div>
              ))}
            </section>
          </>
        )}
      </div>
    </aside>
  );
}

export default MoveDiffDrawer;
