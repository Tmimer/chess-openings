import { useMemo, useState } from 'react';
import { clsx } from 'clsx';
import { Eye, Play, Table2 } from 'lucide-react';
import { computeProgress } from '../../core/progressStats';
import type { ForecastDay, PositionProgress } from '../../core/progressStats';
import type { NormalizedFen, Repertoire } from '../../core/types';

export interface ProgressViewProps {
  repertoires: Repertoire[];
  activeRepertoireId: string;
  /** Drill a single position (switches to that repertoire if needed). */
  onDrillPosition?: (repertoireId: string, fen: NormalizedFen) => void;
  /** Show a position on the board. */
  onShowPosition?: (repertoireId: string, fen: NormalizedFen) => void;
  now?: () => Date;
}

type Scope = 'active' | 'all';

/* Chart colours: validated with the dataviz palette checker against the #171717 surface. */
const BAR = '#8b5cf6'; // violet-500, single-series forecast
const STATE_COLORS = { new: '#0284c7', learning: '#d97706', review: '#059669' } as const;

const pct = (x: number) => `${Math.round(x * 100)}%`;

/** A 1/2/5 × 10^k tick step giving 2-5 intervals up to `max`. */
function niceStep(max: number): number {
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  for (const m of [1, 2, 5, 10]) {
    if (m * mag >= raw) return Math.max(1, m * mag);
  }
  return 10 * mag;
}

/** Long lines keep their end (the position itself); the full line is in the tooltip. */
const MAX_PLIES_SHOWN = 8;

function dayLabel(d: ForecastDay): string {
  if (d.dayOffset === 0) return 'Today';
  if (d.dayOffset === 1) return 'Tomorrow';
  return new Date(d.dateMs).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' });
}

function StatTile({ label, value, hint, testId }: { label: string; value: string; hint?: string; testId: string }) {
  return (
    <div className="rounded-xl bg-neutral-950 p-3 ring-1 ring-white/10" data-testid={testId}>
      <div className="text-xs text-neutral-400">{label}</div>
      <div className="mt-0.5 text-2xl font-semibold tabular-nums text-neutral-50">{value}</div>
      {hint && <div className="mt-0.5 text-[11px] text-neutral-500">{hint}</div>}
    </div>
  );
}

/** Thin segmented bar: New / Learning / Review, with a labelled legend (identity never colour-only). */
function StateBar({ newCount, learning, review }: { newCount: number; learning: number; review: number }) {
  const total = newCount + learning + review;
  const parts = [
    { key: 'new', label: 'New', value: newCount, color: STATE_COLORS.new },
    { key: 'learning', label: 'Learning', value: learning, color: STATE_COLORS.learning },
    { key: 'review', label: 'Review', value: review, color: STATE_COLORS.review },
  ];
  return (
    <div className="space-y-2" data-testid="state-bar">
      <div
        role="img"
        aria-label={parts.map((p) => `${p.label} ${p.value}`).join(', ')}
        className={clsx('flex h-2 w-full gap-[2px] overflow-hidden rounded-full', total === 0 && 'bg-neutral-800')}
      >
        {total > 0 &&
          parts
            .filter((p) => p.value > 0)
            .map((p) => (
              <div
                key={p.key}
                title={`${p.label}: ${p.value} (${pct(p.value / total)})`}
                className="h-full first:rounded-l-full last:rounded-r-full"
                style={{ width: `${(p.value / total) * 100}%`, background: p.color }}
              />
            ))}
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-neutral-300">
        {parts.map((p) => (
          <li key={p.key} className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm" style={{ background: p.color }} aria-hidden="true" />
            {p.label} <span className="tabular-nums text-neutral-100">{p.value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Review forecast: one column per day, hover/focus tooltip per column, optional table view. */
function ForecastChart({ days }: { days: ForecastDay[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const max = Math.max(1, ...days.map((d) => d.count));
  // Clean y-axis top: next "nice" number at or above the max.
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const ticks = Array.from({ length: top / step + 1 }, (_, i) => i * step);
  const total = days.reduce((n, d) => n + d.count, 0);

  return (
    <section
      aria-label="Review forecast"
      data-testid="forecast-chart"
      className="space-y-3 rounded-xl bg-neutral-900 p-4 ring-1 ring-white/10"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-neutral-100">Reviews due, next {days.length} days</h3>
          <p className="text-xs text-neutral-400">
            {total} position{total === 1 ? '' : 's'}. Today includes anything overdue.
          </p>
        </div>
        <button
          type="button"
          aria-pressed={asTable}
          onClick={() => setAsTable((v) => !v)}
          className="inline-flex items-center gap-1 rounded-lg bg-white/5 px-2 py-1 text-[11px] text-neutral-300 ring-1 ring-white/10 hover:bg-white/10"
        >
          <Table2 className="h-3.5 w-3.5" aria-hidden="true" />
          {asTable ? 'Show chart' : 'Show table'}
        </button>
      </div>

      {asTable ? (
        <table className="w-full text-left text-xs" data-testid="forecast-table">
          <thead>
            <tr className="border-b border-white/10 text-neutral-400">
              <th className="py-1.5 font-medium">Day</th>
              <th className="py-1.5 text-right font-medium">Due</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5 tabular-nums text-neutral-200">
            {days.map((d) => (
              <tr key={d.dayOffset}>
                <td className="py-1">{dayLabel(d)}</td>
                <td className="py-1 text-right">{d.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="flex gap-2 pt-4">
          {/* y-axis */}
          <div className="relative h-40 w-6 shrink-0 text-right text-[10px] tabular-nums text-neutral-500" aria-hidden="true">
            {ticks.map((t) => (
              <span key={t} className="absolute right-0 translate-y-1/2 leading-none" style={{ bottom: `${(t / top) * 100}%` }}>
                {t}
              </span>
            ))}
          </div>
          <div className="min-w-0 flex-1">
            <div className="relative h-40">
              {/* hairline gridlines */}
              {ticks.map((t) => (
                <div
                  key={t}
                  aria-hidden="true"
                  className="absolute inset-x-0 border-t border-white/[0.07]"
                  style={{ bottom: `${(t / top) * 100}%` }}
                />
              ))}
              <div className="absolute inset-0 flex items-end" role="list">
                {days.map((d, i) => {
                  const h = (d.count / top) * 100;
                  const label = `${dayLabel(d)}: ${d.count} due`;
                  return (
                    <div
                      key={d.dayOffset}
                      role="listitem"
                      tabIndex={0}
                      aria-label={label}
                      data-testid={`forecast-day-${d.dayOffset}`}
                      onMouseEnter={() => setHover(i)}
                      onMouseLeave={() => setHover((cur) => (cur === i ? null : cur))}
                      onFocus={() => setHover(i)}
                      onBlur={() => setHover((cur) => (cur === i ? null : cur))}
                      className="relative flex h-full flex-1 items-end justify-center outline-none focus-visible:bg-white/5"
                    >
                      {d.count > 0 && (
                        <div
                          className="w-full max-w-6 rounded-t"
                          style={{ height: `${h}%`, background: BAR, opacity: hover === null || hover === i ? 1 : 0.55 }}
                        />
                      )}
                      {/* Selective direct label: today's value cleanly above the bar cap */}
                      {i === 0 && d.count > 0 && (
                        <span
                          className="pointer-events-none absolute -translate-y-0.5 rounded bg-neutral-900/90 px-1 text-[10px] font-semibold tabular-nums text-violet-200"
                          style={{ bottom: `calc(${h}% + 4px)` }}
                        >
                          {d.count}
                        </span>
                      )}
                      {hover === i && (
                        <div
                          role="tooltip"
                          className="pointer-events-none absolute bottom-full z-10 mb-1 whitespace-nowrap rounded-md bg-neutral-800 px-2 py-1 text-[11px] text-neutral-100 shadow-lg ring-1 ring-white/15"
                        >
                          {label}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
            {/* x-axis: clean non-truncating ticks on mobile & desktop */}
            <div className="mt-1.5 flex items-center justify-between text-[10px] text-neutral-400" aria-hidden="true">
              <span>Today</span>
              <span>{days[7] ? dayLabel(days[7]) : '+7d'}</span>
              <span>{days[days.length - 1] ? dayLabel(days[days.length - 1]!) : '+13d'}</span>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function WeakestList({
  rows,
  showRepertoire,
  onDrill,
  onShow,
}: {
  rows: PositionProgress[];
  showRepertoire: boolean;
  onDrill?: ProgressViewProps['onDrillPosition'];
  onShow?: ProgressViewProps['onShowPosition'];
}) {
  return (
    <section
      aria-label="Weakest positions"
      data-testid="weakest-positions"
      className="space-y-3 rounded-xl bg-neutral-900 p-4 ring-1 ring-white/10"
    >
      <div>
        <h3 className="text-sm font-semibold text-neutral-100">Weakest positions</h3>
        <p className="text-xs text-neutral-400">Most often forgotten first, then lowest predicted recall.</p>
      </div>
      {rows.length === 0 ? (
        <p className="rounded-lg bg-neutral-950/60 p-4 text-center text-xs text-neutral-400">
          Nothing reviewed yet. Drill a few positions and your weak spots show up here.
        </p>
      ) : (
        <ol className="space-y-1.5">
          {rows.map((r) => (
            <li
              key={`${r.repertoireId}-${r.fen}`}
              data-testid="weak-position"
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-lg bg-neutral-950 px-3 py-2 ring-1 ring-white/5"
            >
              <div className="min-w-0">
                <div className="truncate font-mono text-xs text-neutral-100" title={r.line.join(' ')}>
                  {r.line.length === 0
                    ? 'Starting position'
                    : r.line.length > MAX_PLIES_SHOWN
                      ? `… ${r.line.slice(-MAX_PLIES_SHOWN).join(' ')}`
                      : r.line.join(' ')}
                </div>
                <div className="mt-0.5 flex flex-wrap gap-x-3 text-[11px] text-neutral-400">
                  {showRepertoire && <span>{r.repertoireName}</span>}
                  <span>
                    Forgotten <span className="tabular-nums text-neutral-200">{r.lapses}×</span>
                  </span>
                  <span>
                    Recall now <span className="tabular-nums text-neutral-200">{pct(r.recall)}</span>
                  </span>
                  <span>
                    Interval <span className="tabular-nums text-neutral-200">{r.stabilityDays.toFixed(1)}d</span>
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 gap-1.5">
                {onShow && (
                  <button
                    type="button"
                    onClick={() => onShow(r.repertoireId, r.fen)}
                    className="inline-flex items-center gap-1 rounded-lg bg-white/5 px-2 py-1 text-[11px] text-neutral-200 ring-1 ring-white/10 hover:bg-white/10"
                  >
                    <Eye className="h-3 w-3" aria-hidden="true" />
                    Show
                  </button>
                )}
                {onDrill && (
                  <button
                    type="button"
                    onClick={() => onDrill(r.repertoireId, r.fen)}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/20 px-2 py-1 text-[11px] font-medium text-emerald-200 ring-1 ring-emerald-400/30 hover:bg-emerald-600/35"
                  >
                    <Play className="h-3 w-3" aria-hidden="true" />
                    Drill
                  </button>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/**
 * Progress dashboard for the FSRS schedule: headline numbers, card-state split, a review forecast and the
 * weakest positions, for the active repertoire or all of them.
 */
export function ProgressView({
  repertoires,
  activeRepertoireId,
  onDrillPosition,
  onShowPosition,
  now = () => new Date(),
}: ProgressViewProps) {
  const [scope, setScope] = useState<Scope>('active');
  const active = repertoires.find((r) => r.id === activeRepertoireId) ?? repertoires[0];
  const inScope = useMemo(
    () => (scope === 'all' ? repertoires : active ? [active] : []),
    [scope, repertoires, active],
  );
  // `now` is read once per render of the inputs; the view re-renders whenever cards change.
  const nowDate = now();
  const nowKey = Math.floor(nowDate.getTime() / 60_000);
  const stats = useMemo(
    () => computeProgress(inScope, new Date(nowKey * 60_000)),
    [inScope, nowKey],
  );

  return (
    <div className="space-y-4 px-3 pb-6 lg:px-0" data-testid="progress-view">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold text-white">Progress</h2>
          <p className="text-xs text-neutral-400">
            {scope === 'all' ? `All ${repertoires.length} repertoires` : active?.name}
          </p>
        </div>
        <div
          role="radiogroup"
          aria-label="Progress scope"
          className="inline-flex rounded-lg bg-neutral-950 p-0.5 text-xs ring-1 ring-white/10"
        >
          {(
            [
              { id: 'active', label: 'This repertoire' },
              { id: 'all', label: 'All repertoires' },
            ] as const
          ).map((o) => (
            <button
              key={o.id}
              type="button"
              role="radio"
              aria-checked={scope === o.id}
              data-testid={`progress-scope-${o.id}`}
              onClick={() => setScope(o.id)}
              className={clsx(
                'rounded-md px-2.5 py-1 font-medium transition',
                scope === o.id ? 'bg-violet-600 text-white' : 'text-neutral-300 hover:text-white',
              )}
            >
              {o.label}
            </button>
          ))}
        </div>
      </header>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatTile testId="stat-due" label="Due now" value={stats.dueNow.toLocaleString()} hint={`of ${stats.trainable} positions`} />
        <StatTile
          testId="stat-recall"
          label="Predicted recall"
          value={stats.recall === null ? '—' : pct(stats.recall)}
          hint="average chance you'd remember a reviewed move right now"
        />
        <StatTile testId="stat-today" label="Reviewed today" value={stats.reviewedToday.toLocaleString()} />
        <StatTile testId="stat-lapses" label="Times forgotten" value={stats.totalLapses.toLocaleString()} hint="lapses across all positions" />
      </div>

      <section className="space-y-2 rounded-xl bg-neutral-900 p-4 ring-1 ring-white/10" aria-label="Card states">
        <h3 className="text-sm font-semibold text-neutral-100">Where your positions are</h3>
        <StateBar newCount={stats.newCount} learning={stats.learningCount} review={stats.reviewCount} />
      </section>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <ForecastChart days={stats.forecast} />
        <WeakestList
          rows={stats.weakest}
          showRepertoire={scope === 'all'}
          onDrill={onDrillPosition}
          onShow={onShowPosition}
        />
      </div>

      {scope === 'all' && (
        <section
          aria-label="Repertoires"
          className="overflow-x-auto rounded-xl bg-neutral-900 p-4 ring-1 ring-white/10"
        >
          <table className="w-full text-left text-xs" data-testid="progress-repertoire-table">
            <thead>
              <tr className="border-b border-white/10 text-neutral-400">
                <th className="py-1.5 font-medium">Repertoire</th>
                <th className="py-1.5 text-right font-medium">Positions</th>
                <th className="py-1.5 text-right font-medium">Due now</th>
                <th className="py-1.5 text-right font-medium">Predicted recall</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5 tabular-nums text-neutral-200">
              {stats.repertoires.map((r) => (
                <tr key={r.id}>
                  <td className="py-1.5">
                    {r.name} <span className="text-neutral-500">({r.color === 'w' ? 'White' : 'Black'})</span>
                  </td>
                  <td className="py-1.5 text-right">{r.trainable}</td>
                  <td className="py-1.5 text-right">{r.dueNow}</td>
                  <td className="py-1.5 text-right">{r.recall === null ? '—' : pct(r.recall)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}

export default ProgressView;
