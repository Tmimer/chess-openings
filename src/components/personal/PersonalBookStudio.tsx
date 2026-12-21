import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import clsx from 'clsx';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  Database,
  DownloadCloud,
  Eye,
  Flame,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Swords,
  Target,
  TrendingUp,
} from 'lucide-react';
import { ChessgroundBoard } from '../board/ChessgroundBoard';
import type { DrawShape } from 'chessground/draw';
import { uciToArrow } from '../board/shapes';
import { legalDests, toFullFen, turnOf } from '../board/chessUtils';
import {
  DEFAULT_VENOM_CONFIG,
  cloneRepertoire,
  createEmptyRepertoire,
  ensureNodeOnRepertoire,
  finalizeRepertoireCards,
  upsertEdgeOnNode,
} from '../builder/builderUtils';
import {
  LichessExplorerQueue,
  computeVenomScore,
  defaultExplorerQueue,
  type LichessExplorerMove,
  type LichessExplorerResponse,
} from '../../core/lichessAutoBuilder';
import { synthesizeFallbackExplorerResponse } from '../../core/explorerFallback';
import {
  getLichessToken,
  isLichessAuthError,
  LICHESS_TOKEN_CHANGE_EVENT,
} from '../../core/lichessToken';
import { STANDARD_START_FEN, normalizeFen } from '../../core/pgnCompiler';
import {
  createEmptyPersonalBook,
  formatYearMonthUtc,
  personalBookSince,
  scanPersonalBookForVenomTasks,
  streamChessComArchives,
  streamLichessPersonalGames,
  type DualPersonalBooks,
  type IndexingProgress,
} from '../../core/personalBookEngine';
import {
  createCachedPositionEvaluator,
  createPersonalBookStockfishEvaluator,
  getAnalysisStockfishBridge,
  getSharedPositionEvaluator,
} from '../../core/engineEvaluator';
import { createDefaultGameIndexer, type GameBatchIndexer } from '../../core/gameIndexer';
import { StockfishUciBridge } from '../../core/stockfishDiffEngine';
import type {
  Color,
  NormalizedFen,
  PersonalBook,
  PersonalMoveStat,
  PersonalNode,
  Repertoire,
  RepertoireInsightTask,
  RepertoireNode,
  VenomConfig,
} from '../../core/types';
import { VenomRepDB, db, getAllPersonalBooks, getPersonalBook, savePersonalBook } from '../../db';
import { LichessTokenConfig } from '../shared/LichessTokenConfig';
import { NEW_REPERTOIRE_TARGET, newInjectRepertoireName, resolveInjectTarget } from './injectTarget';

export type TimeControlOption = 'bullet' | 'blitz' | 'rapid';
export type TaskFilter = 'all' | RepertoireInsightTask['type'];
export type PersonalDateRange = '3m' | '6m' | '1y' | '2y' | 'all';

const DATE_RANGE_OPTIONS: ReadonlyArray<{ id: PersonalDateRange; label: string; months: number | null }> = [
  { id: '3m', label: 'Last 3m', months: 3 },
  { id: '6m', label: 'Last 6m', months: 6 },
  { id: '1y', label: 'Last 1y', months: 12 },
  { id: '2y', label: 'Last 2y', months: 24 },
  { id: 'all', label: 'All time', months: null },
];

const MIN_RATING_OPTIONS = [0, 1400, 1600, 1800, 2000, 2200] as const;
const MIN_GAMES_OPTIONS = [1, 3, 5, 10, 20] as const;

/**
 * Start of a date range, or `null` for all time. Ranges begin with a whole month (UTC): games are downloaded and
 * counted by month.
 */
function dateRangeStartMs(range: PersonalDateRange, nowMs: number): number | null {
  const opt = DATE_RANGE_OPTIONS.find((o) => o.id === range);
  if (!opt || opt.months === null) return null;
  const now = new Date(nowMs);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - opt.months, 1);
}

const isAbort = (err: unknown): boolean => (err as Error | null)?.name === 'AbortError';

const TIME_CONTROL_LABELS: ReadonlyArray<{ id: TimeControlOption; label: string }> = [
  { id: 'bullet', label: 'Bullet' },
  { id: 'blitz', label: 'Blitz' },
  { id: 'rapid', label: 'Rapid' },
];

const TASK_FILTERS: ReadonlyArray<{ id: TaskFilter; label: string }> = [
  { id: 'all', label: 'All Tasks' },
  { id: 'win-rate-leak', label: 'Win-Rate Leaks' },
  { id: 'dry-habit-upgrade', label: 'Replace Dry Moves' },
  { id: 'unpunished-opponent-mistake', label: 'Missed Punishments' },
];

export interface PersonalBookStudioProps {
  /** Active repertoire: the default 1-Click Inject target when its color matches the scanned book. */
  activeRepertoire: Repertoire;
  /** All repertoires, so tasks can be injected into any repertoire of the matching color. */
  repertoires?: Repertoire[];
  /** Invoked after injecting a recommended branch + Stockfish continuation to start drilling. */
  onInjectAndDrill: (
    updatedRepertoire: Repertoire,
    drillNodes: RepertoireNode[],
    focusFen: NormalizedFen,
  ) => void | Promise<void>;
  /** Optional Dexie DB instance override (defaults to singleton `db`). */
  database?: VenomRepDB;
  /** Optional Lichess Explorer serialized queue override. */
  explorerQueue?: LichessExplorerQueue;
  /** Optional Stockfish UCI bridge override. */
  stockfishBridge?: StockfishUciBridge;
  /** Injectable Chess.com archive streamer (default: the core one). */
  streamChessComFn?: typeof streamChessComArchives;
  /** Injectable Lichess NDJSON streamer (default: the core one). */
  streamLichessFn?: typeof streamLichessPersonalGames;
  /** Injectable insight task scanner (default: the core one). */
  scanTasksFn?: typeof scanPersonalBookForVenomTasks;
  /** Game indexer factory per stream (defaults to a Web Worker indexer in browsers). */
  createIndexerFn?: () => GameBatchIndexer;
  /** Optional Venom scoring/building configuration override. */
  venomConfig?: VenomConfig;
  /** Optional fetch implementation for HTTP streaming calls. */
  fetchFn?: typeof fetch;
  /** Optional clock provider for deterministic tests. */
  now?: () => number;
}

interface HistoryStep {
  fen: NormalizedFen;
  san: string;
  uci: string;
}

interface MergedExplorerRow {
  uci: string;
  san: string;
  nextFen?: NormalizedFen;
  isUserTurn: boolean;
  personal?: PersonalMoveStat;
  lichess?: LichessExplorerMove;
  lichessGames: number;
  lichessWinPct: number | null;
  lichessDrawPct: number | null;
  lichessLossPct: number | null;
  venomScore: number | null;
}

const ROOT_NORMALIZED_FEN: NormalizedFen = normalizeFen(STANDARD_START_FEN);

function isDualBooks(res: PersonalBook | DualPersonalBooks): res is DualPersonalBooks {
  return !('nodes' in res);
}

/** Normalize a streamer result (dual books, or a single book for one color) onto `seed`. */
function toDualResult(
  res: PersonalBook | DualPersonalBooks,
  seed: { white: PersonalBook; black: PersonalBook },
): { white: PersonalBook; black: PersonalBook } {
  if (isDualBooks(res)) return { white: res.white ?? seed.white, black: res.black ?? seed.black };
  return res.color === 'w' ? { ...seed, white: res } : { ...seed, black: res };
}

function mergeMoveStatRecord(
  target: Record<string, PersonalMoveStat>,
  source: Record<string, PersonalMoveStat>,
): void {
  for (const [uci, stat] of Object.entries(source)) {
    const existing = target[uci];
    if (!existing) {
      target[uci] = { ...stat };
    } else {
      const totalGames = existing.games + stat.games;
      const weightedRating =
        totalGames > 0
          ? Math.round(
              (existing.avgOpponentRating * existing.games +
                stat.avgOpponentRating * stat.games) /
                totalGames,
            )
          : existing.avgOpponentRating;
      target[uci] = {
        ...existing,
        games: totalGames,
        wins: existing.wins + stat.wins,
        draws: existing.draws + stat.draws,
        losses: existing.losses + stat.losses,
        lastPlayedMs: Math.max(existing.lastPlayedMs, stat.lastPlayedMs),
        avgOpponentRating: weightedRating,
      };
      if (existing.months && stat.months) {
        const months = { ...existing.months };
        for (const [month, [games, wins, draws]] of Object.entries(stat.months)) {
          const [g, w, d] = months[month] ?? [0, 0, 0];
          months[month] = [g + games, w + wins, d + draws];
        }
        target[uci].months = months;
      } else {
        delete target[uci].months;
      }
    }
  }
}

function mergePersonalBooksForView(
  books: PersonalBook[],
  color: Color,
): PersonalBook | null {
  if (books.length === 0) return null;
  if (books.length === 1) return books[0]!;

  const mergedNodes: Record<NormalizedFen, PersonalNode> = {};
  const sealedSet = new Set<string>();
  let totalGamesIndexed = 0;
  let lastSyncedTimestampMs = 0;

  for (const book of books) {
    totalGamesIndexed += book.totalGamesIndexed;
    lastSyncedTimestampMs = Math.max(lastSyncedTimestampMs, book.lastSyncedTimestampMs);
    for (const month of book.sealedArchiveMonths) {
      sealedSet.add(month);
    }

    for (const [fenKey, node] of Object.entries(book.nodes) as Array<
      [NormalizedFen, PersonalNode]
    >) {
      const existing = mergedNodes[fenKey];
      if (!existing) {
        const playerMoves: Record<string, PersonalMoveStat> = {};
        const opponentMoves: Record<string, PersonalMoveStat> = {};
        mergeMoveStatRecord(playerMoves, node.playerMoves);
        mergeMoveStatRecord(opponentMoves, node.opponentMoves);
        mergedNodes[fenKey] = {
          fen: node.fen,
          turn: node.turn,
          totalGames: node.totalGames,
          wins: node.wins,
          draws: node.draws,
          losses: node.losses,
          playerMoves,
          opponentMoves,
        };
      } else {
        existing.totalGames += node.totalGames;
        existing.wins += node.wins;
        existing.draws += node.draws;
        existing.losses += node.losses;
        mergeMoveStatRecord(existing.playerMoves, node.playerMoves);
        mergeMoveStatRecord(existing.opponentMoves, node.opponentMoves);
      }
    }
  }

  return {
    id: `merged:${books.map((b) => b.id).join('+')}`,
    username: books.map((b) => b.username).join(' + '),
    platform: books[0]!.platform,
    color,
    totalGamesIndexed,
    sealedArchiveMonths: Array.from(sealedSet),
    lastSyncedTimestampMs,
    hasMonthlyCounts: books.every((b) => b.hasMonthlyCounts),
    nodes: mergedNodes,
  };
}

function computeNextFen(fen: NormalizedFen, uci: string): NormalizedFen | undefined {
  try {
    const chess = new Chess(toFullFen(fen));
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promotion = uci.length > 4 ? (uci[4] as 'q' | 'r' | 'b' | 'n') : undefined;
    const move = chess.move({ from, to, promotion });
    return move ? normalizeFen(chess.fen()) : undefined;
  } catch {
    return undefined;
  }
}

function formatLineFromHistory(moves: string[]): string {
  if (moves.length === 0) return 'Starting position';
  const parts: string[] = [];
  for (let i = 0; i < moves.length; i += 2) {
    const moveNum = Math.floor(i / 2) + 1;
    const white = moves[i];
    const black = moves[i + 1];
    parts.push(black ? `${moveNum}. ${white} ${black}` : `${moveNum}. ${white}`);
  }
  return parts.join(' ');
}

function computePct(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((part / total) * 100);
}

function makeFilteredFetchFn(
  baseFetch: typeof fetch,
  selectedSpeeds: TimeControlOption[],
  onArchiveMonth: (monthLabel: string) => void,
): typeof fetch {
  const allowed = new Set<string>(selectedSpeeds);
  const filterBySpeed = selectedSpeeds.length < TIME_CONTROL_LABELS.length;

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const chessComArchiveMatch = /\/games\/(\d{4})\/(\d{2})$/.exec(rawUrl);
    if (chessComArchiveMatch) {
      onArchiveMonth(`${chessComArchiveMatch[1]}/${chessComArchiveMatch[2]}`);
    } else if (rawUrl.includes('lichess.org/api/games/user/')) {
      onArchiveMonth('Lichess NDJSON');
    }

    let requestUrl = rawUrl;
    if (filterBySpeed && rawUrl.includes('lichess.org/api/games/user/')) {
      const sep = rawUrl.includes('?') ? '&' : '?';
      if (!rawUrl.includes('perfType=')) {
        requestUrl = `${rawUrl}${sep}perfType=${selectedSpeeds.join(',')}`;
      }
    }

    const res = await baseFetch(requestUrl === rawUrl ? input : requestUrl, init);
    if (!filterBySpeed || !res.ok) return res;

    if (chessComArchiveMatch && typeof res.json === 'function') {
      try {
        const data = (await res.clone().json()) as {
          games?: Array<{ time_class?: string }>;
        };
        if (Array.isArray(data.games)) {
          const filtered = data.games.filter(
            (g) => !g.time_class || allowed.has(g.time_class.toLowerCase()),
          );
          return new Response(JSON.stringify({ ...data, games: filtered }), {
            status: res.status,
            statusText: res.statusText,
            headers: { 'content-type': 'application/json' },
          });
        }
      } catch {
        return res;
      }
    }

    return res;
  };
}

export function PersonalBookStudio({
  activeRepertoire,
  repertoires,
  onInjectAndDrill,
  database = db,
  explorerQueue = defaultExplorerQueue,
  stockfishBridge,
  streamChessComFn = streamChessComArchives,
  streamLichessFn = streamLichessPersonalGames,
  scanTasksFn = scanPersonalBookForVenomTasks,
  createIndexerFn = createDefaultGameIndexer,
  venomConfig = DEFAULT_VENOM_CONFIG,
  fetchFn = globalThis.fetch.bind(globalThis),
  now = () => Date.now(),
}: PersonalBookStudioProps): React.ReactElement {
  const [chessComUsername, setChessComUsername] = useState<string>('');
  const [lichessUsername, setLichessUsername] = useState<string>('');
  const [color, setColor] = useState<Color>(activeRepertoire.color);
  const [selectedSpeeds, setSelectedSpeeds] = useState<TimeControlOption[]>([
    'bullet',
    'blitz',
    'rapid',
  ]);
  /** Reference database the explorer and the leak scan compare against. */
  const [compareDb, setCompareDb] = useState<'lichess' | 'masters'>('lichess');
  const compareLabel = compareDb === 'masters' ? 'Masters' : 'Lichess 2000–2200';
  // The date range decides which games are downloaded, and which of the downloaded ones are counted. Rating and
  // minimum games only narrow the table: they work per move, the rating on its average opponent.
  const [dateRange, setDateRange] = useState<PersonalDateRange>('all');
  const [minRating, setMinRating] = useState<number>(0);
  const [minGames, setMinGames] = useState<number>(1);

  const [personalBook, setPersonalBook] = useState<PersonalBook | null>(null);
  const [streaming, setStreaming] = useState<boolean>(false);
  const [progress, setProgress] = useState<IndexingProgress | null>(null);
  const [currentArchiveLabel, setCurrentArchiveLabel] = useState<string>('');
  const [cachedMonthsCount, setCachedMonthsCount] = useState<number>(0);
  const [streamError, setStreamError] = useState<string | null>(null);

  const [scanProgress, setScanProgress] = useState<{ scanned: number; total: number } | null>(null);
  const scanningTasks = scanProgress !== null;
  const scanAbort = useRef<AbortController | null>(null);
  const streamAbort = useRef<AbortController | null>(null);
  // Leaving the view ends its downloads and engine searches.
  useEffect(
    () => () => {
      scanAbort.current?.abort();
      streamAbort.current?.abort();
    },
    [],
  );
  const [tasks, setTasks] = useState<RepertoireInsightTask[]>([]);
  const [taskFilter, setTaskFilter] = useState<TaskFilter>('all');
  const [injectingTaskId, setInjectingTaskId] = useState<string | null>(null);
  /** User-chosen inject target: a repertoire id, or `NEW_REPERTOIRE_TARGET`. */
  const [injectTargetChoice, setInjectTargetChoice] = useState<string | null>(null);

  const [history, setHistory] = useState<HistoryStep[]>([]);
  const [explorerFen, setExplorerFen] = useState<NormalizedFen>(ROOT_NORMALIZED_FEN);
  const [previewTask, setPreviewTask] = useState<RepertoireInsightTask | null>(null);
  const [hoveredMoveUci, setHoveredMoveUci] = useState<string | null>(null);
  const [explorerState, setExplorerState] = useState<{
    fen: NormalizedFen | null;
    resp: LichessExplorerResponse | null;
  }>({ fen: null, resp: null });
  const [explorerAuthFallback, setExplorerAuthFallback] = useState<boolean>(false);
  const [hasLichessToken, setHasLichessToken] = useState<boolean>(() => Boolean(getLichessToken()));
  const [tokenVersion, setTokenVersion] = useState<number>(0);

  /** First month of the selected date range (`YYYY/MM`). */
  const firstMonth = useMemo(() => {
    const start = dateRangeStartMs(dateRange, now());
    return start === null ? null : formatYearMonthUtc(new Date(start));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new `now` function every render is no new date
  }, [dateRange]);
  /** The player's games in the selected date range. */
  const viewBook = useMemo(
    () => (personalBook && firstMonth ? personalBookSince(personalBook, firstMonth) : personalBook),
    [personalBook, firstMonth],
  );

  const explorerLoading = explorerState.fen !== explorerFen;
  const explorerResp = explorerState.fen === explorerFen ? explorerState.resp : null;

  const effectiveBridge = useMemo(
    () => stockfishBridge ?? getAnalysisStockfishBridge(),
    [stockfishBridge],
  );

  // Task scans run on the dedicated, cached analysis evaluator (shared with the Auto-Builder) and
  // compute real `evalDropCp` per candidate. An injected bridge (tests) gets its own evaluator.
  const scanStockfishEvaluator = useMemo(
    () =>
      createPersonalBookStockfishEvaluator(
        stockfishBridge ? createCachedPositionEvaluator({ bridge: stockfishBridge }) : getSharedPositionEvaluator(),
      ),
    [stockfishBridge],
  );

  useEffect(() => {
    const syncTokenState = () => {
      const configured = Boolean(getLichessToken());
      setHasLichessToken(configured);
      if (configured) {
        setExplorerAuthFallback(false);
      }
      setTokenVersion((v) => v + 1);
    };
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener(LICHESS_TOKEN_CHANGE_EVENT, syncTokenState);
      return () => {
        globalThis.removeEventListener(LICHESS_TOKEN_CHANGE_EVENT, syncTokenState);
      };
    }
    return undefined;
  }, []);

  // Restore last synced accounts cleanly on mount.
  useEffect(() => {
    let cancelled = false;
    void getAllPersonalBooks(database).then((books) => {
      if (cancelled || books.length === 0) return;
      const latestChessCom = books.find((b) => b.platform === 'chesscom');
      const latestLichess = books.find((b) => b.platform === 'lichess');
      setChessComUsername((prev) => prev || latestChessCom?.username || '');
      setLichessUsername((prev) => prev || latestLichess?.username || '');
    });
    return () => {
      cancelled = true;
    };
  }, [database]);

  // Helper to run the Personal-Biased Venom Scanner against a PersonalBook.
  const runTaskScan = useCallback(
    async (bookToScan: PersonalBook) => {
      scanAbort.current?.abort();
      const controller = new AbortController();
      scanAbort.current = controller;
      const { signal } = controller;
      setScanProgress({ scanned: 0, total: 0 });
      let scanFallbackActive = false;
      try {
        const found = await scanTasksFn(
          bookToScan,
          async (fen: NormalizedFen) => {
            if (!scanFallbackActive) {
              try {
                return await explorerQueue.enqueue({
                  fen,
                  ratings: [2000, 2200],
                  speeds: selectedSpeeds,
                  endpoint: compareDb,
                  signal,
                });
              } catch (err) {
                if (isLichessAuthError(err)) {
                  scanFallbackActive = true;
                  setExplorerAuthFallback(true);
                } else {
                  throw err;
                }
              }
            }
            return synthesizeFallbackExplorerResponse({
              fen,
              personalBook: bookToScan,
              stockfishBridge: effectiveBridge,
              signal,
            });
          },
          scanStockfishEvaluator,
          venomConfig,
          {
            signal,
            onProgress: ({ scanned, total, tasks: soFar }) => {
              if (signal.aborted) return;
              setScanProgress({ scanned, total });
              setTasks(soFar);
            },
            fallbackOnAuthError: true,
            onAuthFallback: () => {
              scanFallbackActive = true;
              setExplorerAuthFallback(true);
            },
          },
        );
        if (!signal.aborted) setTasks(found);
      } catch (err) {
        // Stopped: the tasks found until then stay.
        if (!signal.aborted && !isAbort(err)) {
          setStreamError(
            err instanceof Error ? err.message : 'Failed to scan personal book for Venom tasks.',
          );
        }
      } finally {
        // A newer scan has its own progress.
        if (scanAbort.current === controller) setScanProgress(null);
      }
    },
    [effectiveBridge, explorerQueue, scanStockfishEvaluator, scanTasksFn, selectedSpeeds, compareDb, venomConfig],
  );

  // Auto-load persisted PersonalBook(s) from Dexie when account inputs or color change.
  useEffect(() => {
    const trimmedChess = chessComUsername.trim();
    const trimmedLichess = lichessUsername.trim();
    if (!trimmedChess && !trimmedLichess) return;

    let cancelled = false;
    void Promise.all([
      trimmedChess
        ? getPersonalBook('chesscom', trimmedChess, color, database)
        : Promise.resolve(undefined),
      trimmedLichess
        ? getPersonalBook('lichess', trimmedLichess, color, database)
        : Promise.resolve(undefined),
    ]).then((loaded) => {
      if (cancelled) return;
      const present = loaded.filter((b): b is PersonalBook => Boolean(b));
      const merged = mergePersonalBooksForView(present, color);
      if (merged) {
        setPersonalBook(merged);
        setCachedMonthsCount(merged.sealedArchiveMonths.length);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [chessComUsername, lichessUsername, color, database]);

  // Fetch Lichess 2000-2200 stats whenever Explorer FEN, speed filter, or API token changes.
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    void explorerQueue
      .enqueue({
        fen: explorerFen,
        ratings: [2000, 2200],
        speeds: selectedSpeeds,
        endpoint: compareDb,
        signal: controller.signal,
      })
      .then((res) => {
        if (!cancelled) {
          setExplorerState({ fen: explorerFen, resp: res });
          setExplorerAuthFallback(false);
        }
      })
      .catch(async (err) => {
        if (cancelled) return;
        if (isLichessAuthError(err)) {
          setExplorerAuthFallback(true);
          try {
            const fallbackRes = await synthesizeFallbackExplorerResponse({
              fen: explorerFen,
              personalBook: viewBook,
              stockfishBridge: effectiveBridge,
              signal: controller.signal,
            });
            if (!cancelled) {
              setExplorerState({ fen: explorerFen, resp: fallbackRes });
            }
            return;
          } catch {
            // Fall through to null explorer state below
          }
        }
        if (!cancelled) {
          setExplorerState({ fen: explorerFen, resp: null });
        }
      });
    return () => {
      cancelled = true;
      // Positions clicked through quickly must not queue up in front of the one finally shown.
      controller.abort();
    };
  }, [effectiveBridge, explorerFen, explorerQueue, viewBook, selectedSpeeds, compareDb, tokenVersion]);

  const toggleSpeed = (speed: TimeControlOption) => {
    setSelectedSpeeds((prev) => {
      if (prev.includes(speed)) {
        return prev.length > 1 ? prev.filter((s) => s !== speed) : prev;
      }
      return [...prev, speed];
    });
  };

  /** Tasks belong to one color: never offer White's moves for a Black repertoire. */
  const changeColor = (next: Color) => {
    if (next === color) return;
    scanAbort.current?.abort();
    setTasks([]);
    setPreviewTask(null);
    setPersonalBook(null);
    setColor(next);
  };

  const inSelectedRange = (book: PersonalBook): PersonalBook =>
    firstMonth ? personalBookSince(book, firstMonth) : book;

  const handleStreamFullHistory = async () => {
    const trimmedChess = chessComUsername.trim();
    const trimmedLichess = lichessUsername.trim();
    if (!trimmedChess && !trimmedLichess) {
      setStreamError('Enter a Chess.com or Lichess username before streaming history.');
      return;
    }

    const controller = new AbortController();
    streamAbort.current = controller;
    const { signal } = controller;
    const rangeStartMs = dateRangeStartMs(dateRange, now()) ?? undefined;
    let scannable: PersonalBook | null = null;
    scanAbort.current?.abort();
    setStreamError(null);
    setStreaming(true);
    setProgress({ monthsCompleted: 0, totalMonths: 1, gamesIndexed: 0 });
    setCurrentArchiveLabel(trimmedChess ? 'archive' : 'Lichess NDJSON');

    // Index on a Web Worker in the browser (inline in tests), both colors in one stream pass.
    const indexer = createIndexerFn();
    try {
      const syncedBooks: PersonalBook[] = [];
      const wrappedFetch = makeFilteredFetchFn(fetchFn, selectedSpeeds, (label) => {
        setCurrentArchiveLabel(label);
      });

      const loadDualBooks = async (platform: PersonalBook['platform'], username: string) => {
        const [white, black] = await Promise.all(
          (['w', 'b'] as const).map(
            async (c) =>
              (await getPersonalBook(platform, username, c, database)) ??
              createEmptyPersonalBook({ username, platform, color: c }),
          ),
        );
        return { white: white!, black: black! };
      };
      /** Keep what an interrupted download already indexed, so the next one continues from there. */
      const orSaveProgress = async <T,>(download: Promise<T>, saveProgress: () => Promise<void>): Promise<T> => {
        try {
          return await download;
        } catch (err) {
          await saveProgress().catch(() => undefined);
          throw err;
        }
      };
      const partialSpeeds = selectedSpeeds.length < TIME_CONTROL_LABELS.length;
      const speeds = partialSpeeds ? [...selectedSpeeds].sort() : undefined;

      const fresh = (b: PersonalBook) =>
        createEmptyPersonalBook({ id: b.id, username: b.username, platform: b.platform, color: b.color });
      /** Books from older versions can't tell when a move was played: a date range needs them indexed again. */
      const lacksMonths = (b: PersonalBook) =>
        rangeStartMs !== undefined && b.totalGamesIndexed > 0 && !b.hasMonthlyCounts;

      if (trimmedChess) {
        const loaded = await loadDualBooks('chesscom', trimmedChess);
        const indexedChess = [loaded.white, loaded.black].filter((b) => b.totalGamesIndexed > 0);
        const reindex = indexedChess.some(
          (b) =>
            lacksMonths(b) ||
            (b.indexFilters?.speeds ?? []).join() !== (speeds ?? []).join(),
        );
        const dual = reindex ? { white: fresh(loaded.white), black: fresh(loaded.black) } : loaded;
        // Snapshot sealed months: the streamer seals months in place.
        const sealedBefore = {
          white: [...dual.white.sealedArchiveMonths],
          black: [...dual.black.sealedArchiveMonths],
        };
        const viewBook = color === 'w' ? dual.white : dual.black;
        setCachedMonthsCount(viewBook.sealedArchiveMonths.length);

        // Only treat archive months as permanently sealed when indexing all time controls.
        const storable = (book: PersonalBook, side: 'white' | 'black'): PersonalBook =>
          partialSpeeds ? { ...book, sealedArchiveMonths: sealedBefore[side] } : book;

        const res = await orSaveProgress(
          streamChessComFn({
            username: trimmedChess,
            book: dual,
            fetchFn: wrappedFetch,
            politeDelayMs: 250,
            now: new Date(now()),
            indexer,
            signal,
            speeds,
            // Earlier months are left out but not sealed: a wider range picks them up later.
            minDateMs: rangeStartMs,
            onProgress: (p) => {
              setProgress(p);
            },
          }),
          async () => {
            if (reindex) return; // the complete older book is worth more than a fragment
            for (const side of ['white', 'black'] as const) {
              if (dual[side].totalGamesIndexed > 0) {
                await savePersonalBook(storable(dual[side], side), database);
              }
            }
          },
        );
        const updated = toDualResult(res, dual);
        for (const side of ['white', 'black'] as const) {
          const bookToSave = storable(updated[side], side);
          await savePersonalBook(bookToSave, database);
          if (bookToSave.color === color) {
            syncedBooks.push(bookToSave);
            setCachedMonthsCount(bookToSave.sealedArchiveMonths.length);
          }
        }
      }

      if (trimmedLichess) {
        const loaded = await loadDualBooks('lichess', trimmedLichess);
        // Lichess continues from the newest indexed game. Games from before the first indexed one, or of time
        // controls that were left out so far, would never be asked for: start over if any are wanted now.
        const indexed = [loaded.white, loaded.black].filter((b) => b.totalGamesIndexed > 0);
        const startOver = indexed.some(
          (b) =>
            lacksMonths(b) ||
            (b.indexFilters?.speeds ?? []).join() !== (speeds ?? []).join() ||
            (b.indexFilters?.minDateMs ?? 0) > (rangeStartMs ?? 0),
        );
        const dual = startOver ? { white: fresh(loaded.white), black: fresh(loaded.black) } : loaded;
        /** What the book covers once this download is done. */
        const minDateMs = startOver || indexed.length === 0 ? rangeStartMs : indexed[0]!.indexFilters?.minDateMs;
        const res = await orSaveProgress(
          streamLichessFn({
            username: trimmedLichess,
            book: dual,
            fetchFn: wrappedFetch,
            indexer,
            signal,
            speeds,
            minDateMs,
            onProgress: (p) => {
              setProgress(p);
            },
          }),
          async () => {
            if (startOver) return; // the complete older book is worth more than a fragment
            for (const book of [dual.white, dual.black]) {
              if (book.totalGamesIndexed > 0) await savePersonalBook(book, database);
            }
          },
        );
        const updated = toDualResult(res, dual);
        for (const side of ['white', 'black'] as const) {
          const book = updated[side];
          await savePersonalBook(book, database);
          if (book.color === color) syncedBooks.push(book);
        }
      }

      const merged = mergePersonalBooksForView(syncedBooks, color);
      if (merged) {
        setPersonalBook(merged);
        setCachedMonthsCount(merged.sealedArchiveMonths.length);
        scannable = merged;
      }
    } catch (err) {
      if (signal.aborted) {
        setStreamError('Download stopped. The months finished so far are saved.');
        // Refresh visible PersonalBook state from Dexie so saved partial progress appears immediately.
        try {
          const refreshed = (
            await Promise.all([
              trimmedChess ? getPersonalBook('chesscom', trimmedChess, color, database) : Promise.resolve(undefined),
              trimmedLichess ? getPersonalBook('lichess', trimmedLichess, color, database) : Promise.resolve(undefined),
            ])
          ).filter((b): b is PersonalBook => Boolean(b));
          const mergedPartial = mergePersonalBooksForView(refreshed, color);
          if (mergedPartial) {
            setPersonalBook(mergedPartial);
            setCachedMonthsCount(mergedPartial.sealedArchiveMonths.length);
          }
        } catch {
          // Ignore refresh error after abort.
        }
      } else {
        setStreamError(err instanceof Error ? err.message : 'Failed to stream game history.');
      }
    } finally {
      indexer.dispose?.();
      setStreaming(false);
    }
    // The download is done. The scan takes its own time, shows its own progress and can be stopped.
    if (scannable && !signal.aborted) void runTaskScan(inSelectedRange(scannable));
  };

  // Current position node inside PersonalBook.
  const currentPersonalNode: PersonalNode | undefined = useMemo(
    () => viewBook?.nodes[explorerFen],
    [viewBook, explorerFen],
  );

  // Merge Personal moves + Lichess 2000-2200 moves side-by-side for Explorer table.
  const explorerRows: MergedExplorerRow[] = useMemo(() => {
    const nodeTurn = turnOf(explorerFen);
    const isUserTurn = nodeTurn === color;
    const personalMap: Record<string, PersonalMoveStat> = currentPersonalNode
      ? isUserTurn
        ? currentPersonalNode.playerMoves
        : currentPersonalNode.opponentMoves
      : {};

    const lichessByUci = new Map<string, LichessExplorerMove>();
    for (const m of explorerResp?.moves ?? []) {
      lichessByUci.set(m.uci, m);
    }

    const totalPosLichessGames =
      (explorerResp?.white ?? 0) + (explorerResp?.draws ?? 0) + (explorerResp?.black ?? 0);

    const allUcis = new Set<string>([...Object.keys(personalMap), ...lichessByUci.keys()]);
    const rows: MergedExplorerRow[] = [];

    for (const uci of allUcis) {
      const pStat = personalMap[uci];
      const lStat = lichessByUci.get(uci);
      const san = pStat?.san ?? lStat?.san ?? uci;

      let lGames = 0;
      let lWinPct: number | null = null;
      let lDrawPct: number | null = null;
      let lLossPct: number | null = null;
      let vScore: number | null = null;

      if (lStat) {
        lGames = lStat.white + lStat.draws + lStat.black;
        if (lGames > 0) {
          const winsForBookColor = color === 'w' ? lStat.white : lStat.black;
          const lossesForBookColor = color === 'w' ? lStat.black : lStat.white;
          lWinPct = computePct(winsForBookColor, lGames);
          lDrawPct = computePct(lStat.draws, lGames);
          lLossPct = computePct(lossesForBookColor, lGames);
          const totalPos = totalPosLichessGames > 0 ? totalPosLichessGames : lGames;
          // Same Bayesian/Wilson + minimum-sample gate as the Auto-Builder and task scanner
          // (depth = plies from the start position); gated moves show "—" instead of a score.
          const score = computeVenomScore(
            {
              winRate: winsForBookColor / lGames,
              drawRate: lStat.draws / lGames,
              pickRate: totalPos > 0 ? lGames / totalPos : 0,
              moveGames: lGames,
              wins: winsForBookColor,
              parentGames: totalPos,
              depthFromAnchor: history.length,
            },
            venomConfig,
          );
          vScore = score >= 0 ? score : null;
        }
      }

      rows.push({
        uci,
        san,
        nextFen: pStat?.nextFen ?? computeNextFen(explorerFen, uci),
        isUserTurn,
        personal: pStat,
        lichess: lStat,
        lichessGames: lGames,
        lichessWinPct: lWinPct,
        lichessDrawPct: lDrawPct,
        lichessLossPct: lLossPct,
        venomScore: vScore !== null ? Math.round(vScore) : null,
      });
    }

    const filteredRows = rows.filter((row) => {
      if (!row.personal) {
        // Keep Lichess reference moves visible when default filters are active
        return minGames <= 1 && minRating === 0;
      }
      if (row.personal.games < minGames) return false;
      if (minRating > 0 && row.personal.avgOpponentRating > 0 && row.personal.avgOpponentRating < minRating) {
        return false;
      }
      return true;
    });

    filteredRows.sort((a, b) => {
      const personalDiff = (b.personal?.games ?? 0) - (a.personal?.games ?? 0);
      if (personalDiff !== 0) return personalDiff;
      return b.lichessGames - a.lichessGames;
    });

    return filteredRows;
  }, [color, currentPersonalNode, explorerFen, explorerResp, history.length, venomConfig, minRating, minGames]);

  const navigateMove = useCallback(
    (uci: string, san: string, explicitNextFen?: NormalizedFen) => {
      const nextFen = explicitNextFen ?? computeNextFen(explorerFen, uci);
      if (!nextFen) return;
      setPreviewTask(null);
      setHistory((prev) => [...prev, { fen: explorerFen, san, uci }]);
      setExplorerFen(nextFen);
    },
    [explorerFen],
  );

  const handleBoardMove = useCallback(
    (from: string, to: string) => {
      const chess = new Chess(toFullFen(explorerFen));
      const move = chess.move({ from, to, promotion: 'q' });
      if (!move) return;
      const uci = `${move.from}${move.to}${move.promotion ?? ''}`;
      navigateMove(uci, move.san, normalizeFen(chess.fen()));
    },
    [explorerFen, navigateMove],
  );

  const handleStepBack = () => {
    if (history.length === 0) return;
    const prevStep = history[history.length - 1]!;
    setPreviewTask(null);
    setHistory((prev) => prev.slice(0, -1));
    setExplorerFen(prevStep.fen);
  };

  const handleResetExplorer = () => {
    setPreviewTask(null);
    setHistory([]);
    setExplorerFen(ROOT_NORMALIZED_FEN);
  };

  const handlePreviewTask = (task: RepertoireInsightTask) => {
    setPreviewTask(task);
    setExplorerFen(task.fen);

    // Reconstruct clickable breadcrumbs from start FEN when possible.
    const rebuilt: HistoryStep[] = [];
    try {
      const walk = new Chess();
      for (const san of task.moveHistorySan) {
        const before = normalizeFen(walk.fen());
        const move = walk.move(san);
        if (!move) break;
        rebuilt.push({
          fen: before,
          san: move.san,
          uci: `${move.from}${move.to}${move.promotion ?? ''}`,
        });
      }
      if (normalizeFen(walk.fen()) === task.fen) {
        setHistory(rebuilt);
      } else {
        setHistory([]);
      }
    } catch {
      setHistory([]);
    }
  };

  /** Color the current tasks were scanned for (the PersonalBook's color). */
  const taskColor: Color = personalBook?.color ?? color;
  const injectTarget = useMemo(
    () =>
      resolveInjectTarget(
        taskColor,
        activeRepertoire,
        repertoires ?? [],
        injectTargetChoice,
        tasks.map((t) => t.fen),
      ),
    [taskColor, activeRepertoire, repertoires, injectTargetChoice, tasks],
  );

  const handleInjectAndDrill = async (task: RepertoireInsightTask) => {
    setInjectingTaskId(task.id);
    setStreamError(null);
    try {
      // Tasks belong to the scanned book's color: only ever write into a repertoire of that color.
      const base =
        injectTarget.targetId === NEW_REPERTOIRE_TARGET
          ? createEmptyRepertoire(
              newInjectRepertoireName(taskColor),
              taskColor,
              ROOT_NORMALIZED_FEN,
              new Date(now()),
            )
          : injectTarget.matching.find((r) => r.id === injectTarget.targetId);
      if (!base || base.color !== taskColor) {
        throw new Error(
          `Cannot inject ${taskColor === 'w' ? 'White' : 'Black'} moves into a ${
            base?.color === 'w' ? 'White' : 'Black'
          } repertoire. Pick a matching repertoire.`,
        );
      }
      const updated = cloneRepertoire(base);
      const drillCandidateFens: NormalizedFen[] = [];

      // 1. Reconstruct steps from ROOT_NORMALIZED_FEN through task.moveHistorySan
      const prefixSteps: Array<{ fen: NormalizedFen; uci: string; san: string; nextFen: NormalizedFen }> = [];
      const prefixChess = new Chess();
      for (const san of task.moveHistorySan) {
        const before = normalizeFen(prefixChess.fen());
        const mv = prefixChess.move(san);
        if (!mv) break;
        const uci = `${mv.from}${mv.to}${mv.promotion ?? ''}`;
        const after = normalizeFen(prefixChess.fen());
        prefixSteps.push({ fen: before, uci, san: mv.san, nextFen: after });
      }

      // Connect from repertoire.rootFen onward if rootFen matches a point on the path.
      const rootIdx =
        updated.rootFen === ROOT_NORMALIZED_FEN
          ? 0
          : prefixSteps.findIndex((s) => s.fen === updated.rootFen);

      if (rootIdx >= 0) {
        for (let i = rootIdx; i < prefixSteps.length; i += 1) {
          const step = prefixSteps[i]!;
          const prefixNode = ensureNodeOnRepertoire(updated, step.fen);
          upsertEdgeOnNode(prefixNode, {
            uci: step.uci,
            san: step.san,
            nextFen: step.nextFen,
            nags: [],
            annotations: { arrows: [], circles: [] },
          });
          ensureNodeOnRepertoire(updated, step.nextFen);
        }
      } else {
        ensureNodeOnRepertoire(updated, task.fen);
      }

      // 2. Add the recommended Venomous sideline at task.fen.
      const branchChess = new Chess(toFullFen(task.fen));
      const recFrom = task.recommendedMoveUci.slice(0, 2);
      const recTo = task.recommendedMoveUci.slice(2, 4);
      const recPromo =
        task.recommendedMoveUci.length > 4
          ? (task.recommendedMoveUci[4] as 'q' | 'r' | 'b' | 'n')
          : undefined;
      const recMove = branchChess.move({ from: recFrom, to: recTo, promotion: recPromo });
      if (!recMove) {
        throw new Error(`Illegal recommended move ${task.recommendedMoveUci} on position ${task.fen}`);
      }

      const afterRecFen = normalizeFen(branchChess.fen());
      const taskNode = ensureNodeOnRepertoire(updated, task.fen);
      upsertEdgeOnNode(taskNode, {
        uci: task.recommendedMoveUci,
        san: task.recommendedMoveSan || recMove.san,
        nextFen: afterRecFen,
        venomScore: Math.round(task.venomScore),
        ...(task.estimated ? {} : { winRate: task.lichessWinRate }),
        comment: `Venom upgrade: ${task.recommendedMoveSan} (Venom ${Math.round(task.venomScore)}, Cliff +${Math.round(task.opponentCliffCp)}cp)`,
        nags: [],
        annotations: {
          arrows: [{ orig: recMove.from, dest: recMove.to, brush: 'green' }],
          circles: [],
        },
      });
      if (taskNode.turn === updated.color) {
        drillCandidateFens.push(task.fen);
      }

      ensureNodeOnRepertoire(updated, afterRecFen);

      // 3. Extend with Stockfish PV continuation (up to 4 plies).
      try {
        const evalRes = await effectiveBridge.evaluatePosition(toFullFen(afterRecFen), {
          depth: 8,
          multiPv: 1,
        });
        const pvChess = new Chess(toFullFen(afterRecFen));
        let cursorFen = afterRecFen;
        for (const pvUci of evalRes.pv.slice(0, 4)) {
          const from = pvUci.slice(0, 2);
          const to = pvUci.slice(2, 4);
          const promotion = pvUci.length > 4 ? (pvUci[4] as 'q' | 'r' | 'b' | 'n') : undefined;
          const mv = pvChess.move({ from, to, promotion });
          if (!mv) break;
          const nextFen = normalizeFen(pvChess.fen());
          const node = ensureNodeOnRepertoire(updated, cursorFen);
          upsertEdgeOnNode(node, {
            uci: pvUci,
            san: mv.san,
            nextFen,
            nags: [],
            annotations: { arrows: [], circles: [] },
          });
          if (node.turn === updated.color) {
            drillCandidateFens.push(cursorFen);
          }
          ensureNodeOnRepertoire(updated, nextFen);
          cursorFen = nextFen;
        }
      } catch {
        // Proceed with the recommended sideline even if engine PV fails in offline mode.
      }

      finalizeRepertoireCards(updated, new Date(now()));

      const seenDrillFens = new Set<NormalizedFen>();
      const drillNodes: RepertoireNode[] = [];
      for (const fen of drillCandidateFens) {
        if (seenDrillFens.has(fen)) continue;
        seenDrillFens.add(fen);
        const node = updated.nodes[fen];
        if (node && node.edges.length > 0) {
          drillNodes.push(node);
        }
      }

      if (drillNodes.length === 0) {
        const fallbackNode = updated.nodes[task.fen];
        if (fallbackNode && fallbackNode.edges.length > 0) {
          drillNodes.push(fallbackNode);
        }
      }

      await onInjectAndDrill(updated, drillNodes, task.fen);
    } catch (err) {
      setStreamError(
        err instanceof Error ? err.message : 'Failed to inject Venom branch into repertoire.',
      );
    } finally {
      setInjectingTaskId(null);
    }
  };

  // Filter tasks & compute per-type counts.
  const taskCounts = useMemo(() => {
    const counts: Record<TaskFilter, number> = {
      all: tasks.length,
      'win-rate-leak': 0,
      'dry-habit-upgrade': 0,
      'unpunished-opponent-mistake': 0,
    };
    for (const t of tasks) {
      counts[t.type] += 1;
    }
    return counts;
  }, [tasks]);

  const filteredTasks = useMemo(
    () =>
      tasks.filter((t) => {
        if (taskFilter !== 'all' && t.type !== taskFilter) return false;
        if (minGames > 1 && t.gamesReached < minGames) return false;
        return true;
      }),
    [tasks, taskFilter, minGames],
  );

  // Board arrows for previewed task or hovered explorer move.
  const boardShapes: DrawShape[] = useMemo(() => {
    const shapes: DrawShape[] = [];
    if (previewTask && previewTask.fen === explorerFen) {
      const green = uciToArrow(previewTask.recommendedMoveUci, 'green');
      if (green) shapes.push(green);
    }
    if (hoveredMoveUci) {
      const blue = uciToArrow(hoveredMoveUci, 'blue');
      if (blue) shapes.push(blue);
    }
    return shapes;
  }, [explorerFen, hoveredMoveUci, previewTask]);

  const lastMoveTuple: [string, string] | undefined = useMemo(() => {
    const last = history[history.length - 1];
    if (!last || last.uci.length < 4) return undefined;
    return [last.uci.slice(0, 2), last.uci.slice(2, 4)];
  }, [history]);

  const boardDests = useMemo(() => legalDests(toFullFen(explorerFen)), [explorerFen]);
  const currentTotalGames = currentPersonalNode?.totalGames ?? 0;
  const progressPct =
    progress && progress.totalMonths > 0
      ? Math.min(100, Math.round((progress.monthsCompleted / progress.totalMonths) * 100))
      : streaming
        ? 15
        : personalBook
          ? 100
          : 0;

  return (
    <div
      data-testid="personal-book-studio"
      className="mx-auto flex w-full max-w-[1560px] flex-col gap-4 px-3 py-3 text-neutral-100 lg:px-6 lg:py-4"
    >
      {/* 1. Account Sync Header */}
      <section
        aria-label="Personal Game History Sync Header"
        className="rounded-xl bg-neutral-900 p-4 ring-1 ring-white/10"
      >
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div className="grid flex-1 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {/* Chess.com Username */}
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-neutral-300">Chess.com Username</span>
              <input
                type="text"
                data-testid="chesscom-username-input"
                value={chessComUsername}
                onChange={(e) => setChessComUsername(e.target.value)}
                placeholder="e.g. Hikaru"
                className="rounded-lg bg-neutral-950 px-3 py-2 text-sm text-white ring-1 ring-white/15 placeholder:text-neutral-600 focus:ring-violet-400 focus:outline-none"
              />
            </label>

            {/* Lichess Username */}
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-neutral-300">Lichess Username</span>
              <input
                type="text"
                data-testid="lichess-username-input"
                value={lichessUsername}
                onChange={(e) => setLichessUsername(e.target.value)}
                placeholder="e.g. DrNykterstein"
                className="rounded-lg bg-neutral-950 px-3 py-2 text-sm text-white ring-1 ring-white/15 placeholder:text-neutral-600 focus:ring-violet-400 focus:outline-none"
              />
            </label>

            {/* Color Toggle */}
            <div className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-neutral-300">Repertoire Color</span>
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-neutral-950 p-1 ring-1 ring-white/15">
                <button
                  type="button"
                  data-testid="color-toggle-w"
                  aria-pressed={color === 'w'}
                  onClick={() => changeColor('w')}
                  className={clsx(
                    'rounded-md px-3 py-1.5 text-xs font-semibold transition',
                    color === 'w'
                      ? 'bg-neutral-100 text-neutral-950 shadow-xs'
                      : 'text-neutral-400 hover:text-white',
                  )}
                >
                  White
                </button>
                <button
                  type="button"
                  data-testid="color-toggle-b"
                  aria-pressed={color === 'b'}
                  onClick={() => changeColor('b')}
                  className={clsx(
                    'rounded-md px-3 py-1.5 text-xs font-semibold transition',
                    color === 'b'
                      ? 'bg-violet-600 text-white shadow-xs'
                      : 'text-neutral-400 hover:text-white',
                  )}
                >
                  Black
                </button>
              </div>
            </div>

            {/* Time Control Filters */}
            <div className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-neutral-300">Time Controls</span>
              <div className="grid grid-cols-3 gap-1 rounded-lg bg-neutral-950 p-1 ring-1 ring-white/15">
                {TIME_CONTROL_LABELS.map((tc) => {
                  const active = selectedSpeeds.includes(tc.id);
                  return (
                    <button
                      key={tc.id}
                      type="button"
                      data-testid={`tc-${tc.id}`}
                      aria-pressed={active}
                      onClick={() => toggleSpeed(tc.id)}
                      className={clsx(
                        'rounded-md px-2 py-1.5 text-xs font-medium transition',
                        active
                          ? 'bg-emerald-600/30 text-emerald-200 ring-1 ring-emerald-400/50'
                          : 'text-neutral-500 hover:text-neutral-200',
                      )}
                    >
                      {tc.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Stream Action */}
          <div className="flex shrink-0 items-center gap-2">
            {viewBook && viewBook.totalGamesIndexed > 0 && (
              <button
                type="button"
                data-testid="rescan-tasks-btn"
                disabled={streaming || scanningTasks}
                onClick={() => void runTaskScan(viewBook)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-white/5 px-3 py-2 text-xs font-medium text-neutral-200 ring-1 ring-white/10 transition hover:bg-white/10 disabled:opacity-50"
              >
                <RefreshCw
                  className={clsx('h-3.5 w-3.5', scanningTasks && 'animate-spin')}
                  aria-hidden="true"
                />
                <span>{scanningTasks ? 'Scanning...' : 'Rescan Leaks'}</span>
              </button>
            )}

            {streaming && (
              <button
                type="button"
                data-testid="cancel-stream-btn"
                onClick={() => streamAbort.current?.abort()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-white/5 px-3 py-2 text-xs font-medium text-neutral-200 ring-1 ring-white/10 transition hover:bg-white/10"
              >
                Cancel
              </button>
            )}

            <button
              type="button"
              data-testid="stream-history-btn"
              disabled={streaming}
              onClick={() => void handleStreamFullHistory()}
              className="inline-flex items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {streaming ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <DownloadCloud className="h-4 w-4" aria-hidden="true" />
              )}
              <span>
                {streaming
                  ? 'Streaming History...'
                  : dateRange === 'all'
                    ? 'Stream Full History'
                    : `Stream ${DATE_RANGE_OPTIONS.find((o) => o.id === dateRange)!.label}`}
              </span>
            </button>
          </div>
        </div>

        {/* Date range (download and counts) and table filters (Min Rating, Min Games) */}
        <div
          data-testid="personal-harvester-filters"
          className="mt-3 flex flex-wrap items-center justify-between gap-2.5 border-t border-white/10 pt-3 text-xs"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-neutral-400">Date Range:</span>
            <div
              role="radiogroup"
              aria-label="Game Date Range"
              data-testid="personal-date-range-group"
              className="inline-flex flex-wrap rounded-lg bg-neutral-950 p-0.5 ring-1 ring-white/10"
            >
              {DATE_RANGE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  data-testid={`date-range-${opt.id}`}
                  aria-checked={dateRange === opt.id}
                  onClick={() => setDateRange(opt.id)}
                  className={clsx(
                    'rounded-md px-2 py-1 text-[11px] font-medium transition',
                    dateRange === opt.id
                      ? 'bg-violet-600 text-white'
                      : 'text-neutral-400 hover:text-neutral-200',
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <label className="inline-flex items-center gap-1.5 text-[11px] text-neutral-300">
              <span className="text-neutral-400">Min Rating:</span>
              <select
                aria-label="Minimum Opponent Rating"
                data-testid="personal-min-rating-select"
                value={minRating}
                onChange={(e) => setMinRating(Number(e.target.value))}
                className="rounded-lg bg-neutral-950 px-2 py-1 font-mono text-xs text-neutral-100 ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-violet-400"
              >
                {MIN_RATING_OPTIONS.map((r) => (
                  <option key={r} value={r}>
                    {r === 0 ? 'Any' : `${r}+`}
                  </option>
                ))}
              </select>
            </label>

            <label className="inline-flex items-center gap-1.5 text-[11px] text-neutral-300">
              <span className="text-neutral-400">Min Games:</span>
              <select
                aria-label="Minimum Games Filter"
                data-testid="personal-min-games-select"
                value={minGames}
                onChange={(e) => setMinGames(Number(e.target.value))}
                className="rounded-lg bg-neutral-950 px-2 py-1 font-mono text-xs text-neutral-100 ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-violet-400"
              >
                {MIN_GAMES_OPTIONS.map((g) => (
                  <option key={g} value={g}>
                    {g}+ games
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>

        {firstMonth && personalBook && personalBook.totalGamesIndexed > 0 && !personalBook.hasMonthlyCounts && (
          <p data-testid="date-range-legacy-note" className="mt-2 text-[11px] text-amber-200">
            These games were indexed by an older version that didn&apos;t keep dates per move. Stream them again for
            exact numbers in this date range.
          </p>
        )}

        {/* OpeningTree-style Live Progress Bar */}
        {(streaming || progress || (personalBook && personalBook.totalGamesIndexed > 0)) && (
          <div
            data-testid="indexing-progress-container"
            className="mt-3 rounded-lg bg-neutral-950/80 px-3 py-2.5 ring-1 ring-white/10"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2 text-neutral-200">
                <Database className="h-3.5 w-3.5 shrink-0 text-violet-400" aria-hidden="true" />
                <span data-testid="indexing-progress-text" className="font-medium">
                  {streaming
                    ? `Indexing ${currentArchiveLabel || 'history'}... ${(progress?.gamesIndexed ?? 0).toLocaleString()} games processed — ${cachedMonthsCount} historical months cached`
                    : progress
                      ? `Indexed ${currentArchiveLabel || 'full history'} — ${(personalBook?.totalGamesIndexed ?? progress.gamesIndexed).toLocaleString()} games processed — ${cachedMonthsCount} historical months cached`
                      : `Loaded ${(personalBook?.totalGamesIndexed ?? 0).toLocaleString()} indexed games — ${cachedMonthsCount} historical months cached`}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {cachedMonthsCount > 0 && (
                  <span
                    data-testid="sealed-months-badge"
                    className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300 ring-1 ring-emerald-400/30"
                  >
                    {cachedMonthsCount} sealed mo. cached
                  </span>
                )}
                {personalBook && personalBook.lastSyncedTimestampMs > 0 && (
                  <span
                    data-testid="incremental-sync-badge"
                    className="rounded-full bg-sky-500/15 px-2 py-0.5 font-mono text-[10px] font-medium text-sky-200 ring-1 ring-sky-400/30"
                  >
                    {personalBook.platform === 'chesscom' ? 'Synced ' : 'NDJSON since '}
                    {new Date(personalBook.lastSyncedTimestampMs).toLocaleDateString()}
                  </span>
                )}
                <span className="font-mono tabular-nums text-neutral-400">{progressPct}%</span>
              </div>
            </div>
            <div
              role="progressbar"
              aria-label="OpeningTree indexing progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPct}
              data-testid="indexing-progress-bar"
              className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-neutral-800"
            >
              <div
                className={clsx(
                  'h-full rounded-full transition-all duration-300',
                  streaming ? 'bg-violet-500' : 'bg-emerald-500',
                )}
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        )}

        {streamError && (
          <div
            role="alert"
            data-testid="stream-error-banner"
            className="mt-3 flex items-center gap-2 rounded-lg bg-rose-500/15 px-3 py-2 text-xs text-rose-200 ring-1 ring-rose-400/30"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
            <span>{streamError}</span>
          </div>
        )}

        {(!hasLichessToken || explorerAuthFallback) && (
          <LichessTokenConfig
            compact
            className="mt-3"
            authErrorOccurred={explorerAuthFallback}
            fallbackActive={explorerAuthFallback}
            onTokenSaved={(tok) => {
              if (tok) {
                setExplorerAuthFallback(false);
                setTokenVersion((v) => v + 1);
              }
            }}
          />
        )}
      </section>

      {/* 2. Main Split Workspace: Board + Personal Explorer | Task-Based Venom Queue */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Left & Center Column (7 cols on XL): Board Preview + Interactive OpeningTree Explorer */}
        <div className="flex flex-col gap-4 xl:col-span-7">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
            {/* Board Preview Card (5 cols) */}
            <section
              aria-label="Position Preview Board"
              className="flex flex-col gap-2.5 rounded-xl bg-neutral-900 p-3 ring-1 ring-white/10 md:col-span-5"
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold tracking-wide text-neutral-300 uppercase">
                  Position Preview
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid="explorer-back-btn"
                    disabled={history.length === 0}
                    onClick={handleStepBack}
                    aria-label="Step back one move"
                    className="rounded-md bg-white/5 p-1.5 text-neutral-300 transition hover:bg-white/10 disabled:opacity-40"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    data-testid="explorer-reset-btn"
                    disabled={history.length === 0 && !previewTask}
                    onClick={handleResetExplorer}
                    aria-label="Reset to starting position"
                    className="rounded-md bg-white/5 p-1.5 text-neutral-300 transition hover:bg-white/10 disabled:opacity-40"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="mx-auto w-full max-w-[340px]">
                <ChessgroundBoard
                  fen={toFullFen(explorerFen)}
                  orientation={color}
                  movableColor={turnOf(explorerFen)}
                  dests={boardDests}
                  lastMove={lastMoveTuple}
                  shapes={boardShapes}
                  onMove={handleBoardMove}
                />
              </div>

              {/* Breadcrumbs */}
              <div
                data-testid="explorer-breadcrumbs"
                className="flex flex-wrap items-center gap-1 rounded-lg bg-neutral-950/70 px-2.5 py-1.5 text-xs text-neutral-300 ring-1 ring-white/5"
              >
                <button
                  type="button"
                  onClick={handleResetExplorer}
                  className="font-medium text-violet-300 hover:underline"
                >
                  Start
                </button>
                {history.map((step, idx) => (
                  <React.Fragment key={`${step.fen}-${idx}`}>
                    <ChevronRight className="h-3 w-3 text-neutral-600" aria-hidden="true" />
                    <span>{step.san}</span>
                  </React.Fragment>
                ))}
              </div>

              {previewTask && (
                <div
                  data-testid="active-preview-banner"
                  className="rounded-lg bg-emerald-500/10 p-2.5 text-xs text-emerald-100 ring-1 ring-emerald-400/30"
                >
                  <div className="flex items-center justify-between gap-2 font-semibold">
                    <span>Previewing Venom Sideline: {previewTask.recommendedMoveSan}</span>
                    <span>Score {Math.round(previewTask.venomScore)}</span>
                  </div>
                  <p className="mt-1 text-[11px] text-emerald-200/80">
                    Green arrow marks recommended {previewTask.recommendedMoveSan} (
                    {previewTask.estimated ? 'Estimated' : 'Lichess'} Win{' '}
                    {Math.round(previewTask.lichessWinRate * 100)}%, Cliff +
                    {Math.round(previewTask.opponentCliffCp)}cp).
                  </p>
                </div>
              )}
            </section>

            {/* Interactive Personal OpeningTree Explorer Table (7 cols) */}
            <section
              aria-label="Personal OpeningTree Explorer"
              className="flex flex-col gap-3 rounded-xl bg-neutral-900 p-3.5 ring-1 ring-white/10 md:col-span-7"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-white">
                    Personal OpeningTree Explorer
                  </h2>
                  <p className="text-xs text-neutral-400">
                    {turnOf(explorerFen) === color
                      ? `Your move — compare your actual results vs ${compareLabel} & Venom`
                      : `Opponent move — your score vs ${compareLabel} frequencies`}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {explorerLoading && (
                    <span className="inline-flex items-center gap-1 text-xs text-violet-300">
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                      <span>{compareLabel}...</span>
                    </span>
                  )}
                  <div
                    role="radiogroup"
                    aria-label="Compare with"
                    className="inline-flex rounded-lg bg-neutral-950 p-0.5 text-[11px] ring-1 ring-white/10"
                  >
                    {(
                      [
                        { id: 'lichess', label: 'Lichess 2000+' },
                        { id: 'masters', label: 'Masters' },
                      ] as const
                    ).map((db) => (
                      <button
                        key={db.id}
                        type="button"
                        role="radio"
                        data-testid={`compare-db-${db.id}`}
                        aria-checked={compareDb === db.id}
                        onClick={() => setCompareDb(db.id)}
                        className={clsx(
                          'rounded-md px-2 py-0.5 font-semibold transition',
                          compareDb === db.id ? 'bg-violet-600 text-white' : 'text-neutral-400 hover:text-white',
                        )}
                      >
                        {db.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Position Personal Summary Bar */}
              <div
                data-testid="position-summary-bar"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-neutral-950 px-3 py-2 text-xs ring-1 ring-white/10"
              >
                <span className="font-medium text-neutral-200">
                  {currentTotalGames > 0
                    ? `${currentTotalGames.toLocaleString()} personal games`
                    : 'No personal games at this position yet'}
                </span>
                {currentPersonalNode && currentTotalGames > 0 && (
                  <div className="flex items-center gap-2 tabular-nums">
                    <span className="text-emerald-400">
                      {computePct(currentPersonalNode.wins, currentTotalGames)}% W
                    </span>
                    <span className="text-neutral-400">
                      {computePct(currentPersonalNode.draws, currentTotalGames)}% D
                    </span>
                    <span className="text-rose-400">
                      {computePct(currentPersonalNode.losses, currentTotalGames)}% L
                    </span>
                  </div>
                )}
              </div>

              {/* Side-by-side Move Table */}
              <div className="overflow-x-auto">
                <table
                  data-testid="personal-explorer-table"
                  className="w-full border-collapse text-left text-xs"
                >
                  <thead>
                    <tr className="border-b border-white/10 text-[10px] font-medium text-neutral-400 uppercase sm:text-[11px]">
                      <th className="py-2 pr-1.5 sm:pr-2">Move</th>
                      <th className="py-2 pr-1.5 sm:pr-2">Games</th>
                      <th className="py-2 pr-1.5 sm:min-w-[115px] sm:pr-2">Your W/D/L</th>
                      <th className="py-2 pr-1.5 sm:min-w-[110px] sm:pr-2">
                        {explorerResp?.estimated ? 'SF + Personal' : compareLabel}
                      </th>
                      <th className="py-2 text-right">Venom</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {explorerRows.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-6 text-center text-neutral-500">
                          Stream your Chess.com or Lichess games above to populate your personal tree.
                        </td>
                      </tr>
                    ) : (
                      explorerRows.slice(0, 14).map((row) => {
                        const pGames = row.personal?.games ?? 0;
                        const pWin = row.personal ? computePct(row.personal.wins, pGames) : 0;
                        const pDraw = row.personal ? computePct(row.personal.draws, pGames) : 0;
                        const pLoss = row.personal ? Math.max(0, 100 - pWin - pDraw) : 0;

                        return (
                          <tr
                            key={row.uci}
                            data-testid={`explorer-row-${row.uci}`}
                            onMouseEnter={() => setHoveredMoveUci(row.uci)}
                            onMouseLeave={() => setHoveredMoveUci(null)}
                            className="transition hover:bg-white/5"
                          >
                            <td className="py-2 pr-2 font-semibold">
                              <button
                                type="button"
                                onClick={() => navigateMove(row.uci, row.san, row.nextFen)}
                                className="inline-flex items-center gap-1 rounded bg-white/5 px-2 py-1 font-mono text-xs text-white ring-1 ring-white/10 hover:bg-violet-600/30 hover:ring-violet-400/50"
                              >
                                {row.san}
                              </button>
                            </td>
                            <td className="py-2 pr-2 tabular-nums text-neutral-300">
                              {pGames > 0 ? pGames.toLocaleString() : '—'}
                            </td>
                            <td className="py-2 pr-2">
                              {pGames > 0 ? (
                                <div className="flex flex-col gap-1">
                                  <div className="flex h-2 w-full overflow-hidden rounded-full bg-neutral-800">
                                    <div
                                      className="bg-emerald-500"
                                      style={{ width: `${pWin}%` }}
                                    />
                                    <div
                                      className="bg-neutral-400"
                                      style={{ width: `${pDraw}%` }}
                                    />
                                    <div
                                      className="bg-rose-500"
                                      style={{ width: `${pLoss}%` }}
                                    />
                                  </div>
                                  <span className="text-[10px] tabular-nums text-neutral-400">
                                    {pWin}% / {pDraw}% / {pLoss}%
                                  </span>
                                </div>
                              ) : (
                                <span className="text-neutral-600">Not played</span>
                              )}
                            </td>
                            <td className="py-2 pr-1.5 sm:pr-2">
                              {row.lichessWinPct !== null ? (
                                <div className="flex flex-col gap-0.5 whitespace-nowrap tabular-nums">
                                  <span className="text-[10px] text-neutral-200 sm:text-[11px]">
                                    {row.lichessWinPct}% W · {row.lichessDrawPct}% D · {row.lichessLossPct}% L
                                  </span>
                                  <span className="text-[10px] text-neutral-500">
                                    {explorerResp?.estimated
                                      ? 'estimated, no game data'
                                      : `${row.lichessGames.toLocaleString()} games`}
                                  </span>
                                </div>
                              ) : (
                                <span className="text-neutral-600">—</span>
                              )}
                            </td>
                            <td className="py-2 text-right">
                              {row.venomScore !== null ? (
                                <span
                                  data-testid={`venom-score-${row.uci}`}
                                  className={clsx(
                                    'inline-flex items-center rounded-md px-2 py-0.5 font-semibold tabular-nums ring-1',
                                    row.venomScore >= 70
                                      ? 'bg-emerald-500/15 text-emerald-300 ring-emerald-400/40'
                                      : row.venomScore >= 45
                                        ? 'bg-amber-500/15 text-amber-300 ring-amber-400/40'
                                        : 'bg-white/5 text-neutral-300 ring-white/10',
                                  )}
                                >
                                  {row.venomScore}
                                </span>
                              ) : (
                                <span
                                  className="text-neutral-600"
                                  title={
                                    row.lichessGames > 0
                                      ? 'Below the minimum sample size or Stockfish gate: no Venom score'
                                      : undefined
                                  }
                                >
                                  —
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </div>

        {/* Right Column (5 cols on XL): Task-Based Venom Upgrades & Leaks Queue */}
        <section
          aria-label="Venom Upgrades and Leaks Queue"
          className="flex flex-col gap-3 rounded-xl bg-neutral-900 p-4 ring-1 ring-white/10 xl:col-span-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="flex items-center gap-1.5 text-sm font-semibold text-white">
                <Flame className="h-4 w-4 text-amber-400" aria-hidden="true" />
                <span>Venom Upgrades &amp; Leaks Queue</span>
              </h2>
              <p className="text-xs text-neutral-400">
                Ranked by personal frequency × Venom sharpness score
              </p>
            </div>
            {scanningTasks && (
              <span className="inline-flex items-center gap-2 text-xs text-amber-300">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                <span data-testid="scan-progress">
                  Analyzing habits...
                  {scanProgress.total > 0 && ` ${scanProgress.scanned} / ${scanProgress.total} positions`}
                </span>
                <button
                  type="button"
                  data-testid="cancel-scan-btn"
                  onClick={() => scanAbort.current?.abort()}
                  className="rounded-lg bg-white/5 px-2 py-1 font-medium text-neutral-200 ring-1 ring-white/10 hover:bg-white/10"
                >
                  Stop
                </button>
              </span>
            )}
          </div>

          {/* Filter Pills */}
          <label className="flex flex-wrap items-center gap-2 text-xs text-neutral-300">
            <span className="font-medium">
              Inject {taskColor === 'w' ? 'White' : 'Black'} upgrades into:
            </span>
            <select
              data-testid="inject-target-select"
              aria-label="Inject target repertoire"
              value={injectTarget.targetId}
              onChange={(e) => setInjectTargetChoice(e.target.value)}
              className="min-w-0 flex-1 rounded-lg bg-neutral-950 px-2 py-1 text-xs text-neutral-100 ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-emerald-400"
            >
              {injectTarget.matching.map((rep) => (
                <option key={rep.id} value={rep.id}>
                  {rep.name}
                  {rep.id === activeRepertoire.id ? ' (active)' : ''}
                </option>
              ))}
              <option value={NEW_REPERTOIRE_TARGET}>
                + New {taskColor === 'w' ? 'White' : 'Black'} repertoire
              </option>
            </select>
          </label>
          {activeRepertoire.color !== taskColor && (
            <p
              data-testid="inject-color-notice"
              className="rounded-lg bg-amber-950/40 px-2.5 py-1.5 text-[11px] text-amber-200 ring-1 ring-amber-400/30"
            >
              These are {taskColor === 'w' ? 'White' : 'Black'} tasks, but the active repertoire (
              {activeRepertoire.name}) is {activeRepertoire.color === 'w' ? 'White' : 'Black'}. They will
              go into the repertoire selected above.
            </p>
          )}

          <div
            data-testid="task-filter-bar"
            role="tablist"
            aria-label="Filter insight tasks"
            className="flex flex-wrap gap-1.5"
          >
            {TASK_FILTERS.map((filter) => {
              const selected = taskFilter === filter.id;
              return (
                <button
                  key={filter.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`task-filter-${filter.id}`}
                  onClick={() => setTaskFilter(filter.id)}
                  className={clsx(
                    'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition',
                    selected
                      ? 'bg-violet-600 text-white shadow-xs'
                      : 'bg-neutral-950 text-neutral-300 ring-1 ring-white/10 hover:bg-white/10',
                  )}
                >
                  <span>{filter.label}</span>
                  <span
                    className={clsx(
                      'rounded px-1.5 py-0.5 text-[10px] tabular-nums',
                      selected ? 'bg-white/20 text-white' : 'bg-white/5 text-neutral-400',
                    )}
                  >
                    {taskCounts[filter.id]}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Task Cards List */}
          <div className="flex max-h-[680px] flex-col gap-3 overflow-y-auto pr-1">
            {filteredTasks.length === 0 ? (
              <div
                data-testid="empty-tasks-state"
                className="rounded-lg border border-dashed border-white/10 bg-neutral-950/60 p-6 text-center text-xs text-neutral-400"
              >
                {viewBook && viewBook.totalGamesIndexed > 0
                  ? scanningTasks
                    ? `Scanning your most-reached positions with ${compareLabel} & Stockfish...`
                    : 'No matching leaks or dry habits found for this filter.'
                  : 'Stream your game history to uncover win-rate leaks, dry habits, and unpunished opponent mistakes.'}
              </div>
            ) : (
              filteredTasks.map((task) => {
                const isInjecting = injectingTaskId === task.id;
                const typeBadge =
                  task.type === 'win-rate-leak'
                    ? {
                        label: 'Win-Rate Leak',
                        classes: 'bg-rose-500/15 text-rose-300 ring-rose-400/30',
                        icon: AlertTriangle,
                      }
                    : task.type === 'dry-habit-upgrade'
                      ? {
                          label: 'Replace Dry Move',
                          classes: 'bg-amber-500/15 text-amber-300 ring-amber-400/30',
                          icon: Sparkles,
                        }
                      : {
                          label: 'Missed Punishment',
                          classes: 'bg-cyan-500/15 text-cyan-300 ring-cyan-400/30',
                          icon: Swords,
                        };
                const BadgeIcon = typeBadge.icon;

                return (
                  <article
                    key={task.id}
                    data-testid="insight-task-card"
                    className="flex flex-col gap-2.5 rounded-xl bg-neutral-950 p-3.5 ring-1 ring-white/10"
                  >
                    {/* Top Row: Type Badge + Games Reached */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span
                        className={clsx(
                          'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-semibold ring-1',
                          typeBadge.classes,
                        )}
                      >
                        <BadgeIcon className="h-3 w-3" aria-hidden="true" />
                        <span>{typeBadge.label}</span>
                      </span>
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-neutral-300 tabular-nums">
                        <Activity className="h-3.5 w-3.5 text-violet-400" aria-hidden="true" />
                        <span>Reached {task.gamesReached} times</span>
                      </span>
                    </div>

                    {/* Move Sequence */}
                    <p className="font-mono text-xs text-neutral-300">
                      {formatLineFromHistory(task.moveHistorySan)}
                    </p>

                    {/* Habit vs Recommended Sideline */}
                    <div className="grid grid-cols-2 gap-2 rounded-lg bg-neutral-900/90 p-2.5 text-xs ring-1 ring-white/5">
                      <div>
                        <span className="block text-[10px] text-neutral-400 uppercase">
                          Your Current Move
                        </span>
                        <span className="mt-0.5 block font-semibold text-rose-300">
                          {task.userCurrentMoveSan ?? 'Missed refutation'} (
                          {Math.round(task.userWinRate * 100)}% win)
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] text-neutral-400 uppercase">
                          Venomous Sideline
                        </span>
                        <span className="mt-0.5 block font-semibold text-emerald-300">
                          {task.recommendedMoveSan}
                        </span>
                      </div>
                    </div>

                    {/* Quantitative Metrics Pills */}
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 font-semibold text-emerald-300 ring-1 ring-emerald-400/30">
                        <Target className="h-3 w-3" aria-hidden="true" />
                        <span>Venom {Math.round(task.venomScore)}</span>
                      </span>
                      <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-2 py-0.5 font-semibold text-amber-200 ring-1 ring-amber-400/30">
                        <TrendingUp className="h-3 w-3" aria-hidden="true" />
                        <span>
                          Cliff {task.opponentCliffCp >= 0 ? '+' : ''}
                          {Math.round(task.opponentCliffCp)} cp
                        </span>
                      </span>
                      <span className="rounded bg-white/5 px-2 py-0.5 font-medium text-neutral-200 ring-1 ring-white/10">
                        {task.estimated ? 'Estimated' : 'Lichess'} Win {Math.round(task.lichessWinRate * 100)}%
                      </span>
                    </div>

                    {/* Actions */}
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        data-testid="preview-task-btn"
                        onClick={() => handlePreviewTask(task)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-white/5 px-2.5 py-1.5 text-xs font-medium text-neutral-200 ring-1 ring-white/10 transition hover:bg-white/10"
                      >
                        <Eye className="h-3.5 w-3.5 text-violet-300" aria-hidden="true" />
                        <span>Preview on Board</span>
                      </button>

                      <button
                        type="button"
                        data-testid="inject-drill-btn"
                        disabled={isInjecting}
                        onClick={() => void handleInjectAndDrill(task)}
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-emerald-500 disabled:opacity-60"
                      >
                        {isInjecting ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <Play className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        <span>1-Click Inject into Repertoire &amp; Drill Now</span>
                      </button>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
