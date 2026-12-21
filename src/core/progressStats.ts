/**
 * Progress statistics for the FSRS drill schedule: what is due, how well the user is predicted to
 * remember their repertoire right now, the review forecast for the coming days, and the weakest positions.
 *
 * Pure: everything is derived from the repertoires' cards at `now`. (Review history is not stored, only each
 * card's latest state, so "reviewed today" counts positions whose last review was today.)
 */
import { State, fsrs } from 'ts-fsrs';
import type { FSRS } from 'ts-fsrs';
import { findSanPathToFen } from './lichessAutoBuilder';
import { toFsrsCard } from './types';
import type { FSRSCardState, NormalizedFen, Repertoire, RepertoireNode } from './types';

export interface PositionProgress {
  repertoireId: string;
  repertoireName: string;
  fen: NormalizedFen;
  /** Moves from the repertoire root, e.g. `["1. e4", "1... c5"]`. */
  line: string[];
  /** Predicted probability (0..1) of recalling the move right now. */
  recall: number;
  stabilityDays: number;
  lapses: number;
  dueMs: number;
}

export interface ForecastDay {
  /** 0 = today (includes everything already overdue). */
  dayOffset: number;
  /** Local midnight of that day, epoch ms. */
  dateMs: number;
  count: number;
}

export interface RepertoireProgressRow {
  id: string;
  name: string;
  color: 'w' | 'b';
  trainable: number;
  dueNow: number;
  /** Mean predicted recall over reviewed positions, or `null` if none has been reviewed. */
  recall: number | null;
}

export interface ProgressSummary {
  /** Positions where the repertoire owner is to move and has a move to play. */
  trainable: number;
  newCount: number;
  learningCount: number;
  reviewCount: number;
  dueNow: number;
  /** Mean predicted recall over reviewed (non-new) positions, or `null` if none has been reviewed. */
  recall: number | null;
  totalLapses: number;
  reviewedToday: number;
  forecast: ForecastDay[];
  weakest: PositionProgress[];
  repertoires: RepertoireProgressRow[];
}

const DAY_MS = 86_400_000;

let scheduler: FSRS | undefined;
const defaultScheduler = () => (scheduler ??= fsrs());

function startOfLocalDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function isTrainable(rep: Repertoire, node: RepertoireNode): boolean {
  return node.turn === rep.color && node.edges.length > 0;
}

function isNew(card: FSRSCardState | undefined): boolean {
  return !card || card.state === State.New;
}

function recallOf(card: FSRSCardState, now: Date, s: FSRS): number {
  try {
    const r = s.retrievability(toFsrsCard(card), now);
    return Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0;
  } catch {
    return 0;
  }
}

export function computeProgress(
  repertoires: readonly Repertoire[],
  now: Date = new Date(),
  opts: { forecastDays?: number; weakestCount?: number; scheduler?: FSRS } = {},
): ProgressSummary {
  const days = opts.forecastDays ?? 14;
  const s = opts.scheduler ?? defaultScheduler();
  const nowMs = now.getTime();
  const today = startOfLocalDay(now);

  const forecast: ForecastDay[] = Array.from({ length: days }, (_, i) => {
    const date = new Date(today);
    date.setDate(date.getDate() + i);
    return { dayOffset: i, dateMs: date.getTime(), count: 0 };
  });

  let trainable = 0;
  let newCount = 0;
  let learningCount = 0;
  let reviewCount = 0;
  let dueNow = 0;
  let totalLapses = 0;
  let reviewedToday = 0;
  let recallSum = 0;
  let recallN = 0;
  const reviewed: Array<Omit<PositionProgress, 'line'> & { rep: Repertoire }> = [];
  const rows: RepertoireProgressRow[] = [];

  for (const rep of repertoires) {
    const row: RepertoireProgressRow = { id: rep.id, name: rep.name, color: rep.color, trainable: 0, dueNow: 0, recall: null };
    let repRecallSum = 0;
    let repRecallN = 0;

    for (const node of Object.values(rep.nodes)) {
      if (!isTrainable(rep, node)) continue;
      trainable += 1;
      row.trainable += 1;
      const card = node.card;
      const dueMs = card ? new Date(card.due).getTime() : nowMs;
      const due = !card || dueMs <= nowMs;
      if (due) {
        dueNow += 1;
        row.dueNow += 1;
      }

      // Forecast by local calendar day; overdue lands on today, beyond the window is dropped.
      // Use Math.round so 23-hour spring-forward DST days don't truncate down by 1 day.
      const offset = due ? 0 : Math.round((startOfLocalDay(new Date(dueMs)) - today) / DAY_MS);
      if (offset >= 0 && offset < days) forecast[offset]!.count += 1;

      if (isNew(card)) {
        newCount += 1;
        continue;
      }
      if (card!.state === State.Review) reviewCount += 1;
      else learningCount += 1;
      totalLapses += card!.lapses;
      if (card!.lastReviewMs >= today) reviewedToday += 1;

      const recall = recallOf(card!, now, s);
      recallSum += recall;
      recallN += 1;
      repRecallSum += recall;
      repRecallN += 1;
      reviewed.push({
        rep,
        repertoireId: rep.id,
        repertoireName: rep.name,
        fen: node.fen,
        recall,
        stabilityDays: card!.stability,
        lapses: card!.lapses,
        dueMs,
      });
    }
    row.recall = repRecallN > 0 ? repRecallSum / repRecallN : null;
    rows.push(row);
  }

  // Weakest: most lapses first, then lowest predicted recall.
  const weakest = reviewed
    .sort((a, b) => b.lapses - a.lapses || a.recall - b.recall || a.stabilityDays - b.stabilityDays)
    .slice(0, opts.weakestCount ?? 8)
    .map(({ rep, ...p }) => ({ ...p, line: findSanPathToFen(rep, p.fen).map((ply) => ply.label) }));

  return {
    trainable,
    newCount,
    learningCount,
    reviewCount,
    dueNow,
    recall: recallN > 0 ? recallSum / recallN : null,
    totalLapses,
    reviewedToday,
    forecast,
    weakest,
    repertoires: rows,
  };
}
