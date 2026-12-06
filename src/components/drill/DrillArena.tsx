import { useEffect, useMemo, useRef, useState } from 'react';
import { clsx } from 'clsx';
import { Cpu, RotateCcw } from 'lucide-react';
import { normalizeFen } from '../../core/pgnCompiler';
import { analyzePositionMultiPv, diffMoves } from '../../core/stockfishDiffEngine';
import type { MultiPvLine } from '../../core/stockfishDiffEngine';
import {
  drillBoardFen,
  dueNodes,
  findBookEdge,
  gradeAttempt,
  isSessionComplete,
  nextWeakEntry,
  primaryEdge,
} from '../../core/drillEngine';
import type { DrillOutcome, WeakQueueEntry } from '../../core/drillEngine';
import type {
  Color,
  FSRSCardState,
  MoveDiffResult,
  NormalizedFen,
  Repertoire,
  RepertoireNode,
} from '../../core/types';
import { ChessgroundBoard } from '../board/ChessgroundBoard';
import { applyUci, destsForUci, isPromotionMove, legalDests, toFullFen } from '../board/chessUtils';
import { buildAutoShapes, diffToHighlights, hintHighlight } from '../board/shapes';
import type { SquareHighlight } from '../board/shapes';
import { ActionBar } from './ActionBar';
import { MoveDiffDrawer } from './MoveDiffDrawer';

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export interface DrillSummary {
  reviewed: number;
  coldPasses: number;
  assistedPasses: number;
  fullMisses: number;
}

export interface DrillArenaProps {
  repertoire: Repertoire;
  /** Nodes to drill, in order. Defaults to `dueNodes(repertoire)`. */
  nodes?: RepertoireNode[];
  /** Called with the updated card after every graded attempt (persist it, e.g. to Dexie). */
  onCardUpdate?: (card: FSRSCardState) => void;
  onSessionComplete?: (summary: DrillSummary) => void;
  /** Injectable for tests; defaults to `diffMoves` from `core/stockfishDiffEngine`. */
  diffFn?: typeof diffMoves;
  /** Injectable for tests; defaults to `analyzePositionMultiPv` from `core/stockfishDiffEngine`. */
  analyzeMultiPvFn?: typeof analyzePositionMultiPv;
  /** Called whenever the displayed board's normalized FEN changes (drill navigation or sandbox exploration). */
  onBoardFenChange?: (fen: NormalizedFen) => void;
  /** Clock for FSRS reviews. */
  now?: () => Date;
}

type Phase = 'awaiting' | 'hint' | 'forced' | 'resolved' | 'complete';

interface Session {
  /** Remaining main-pass nodes (excluding the current one). */
  queue: NormalizedFen[];
  currentFen: NormalizedFen | null;
  /** Increments every time a node is (re)started, even if it is the same node again. */
  serial: number;
  total: number;
  /** Cards updated during this session. */
  cards: Record<string, FSRSCardState>;
  /** The lock: the session cannot complete while this is non-empty. */
  weak: WeakQueueEntry[];
  phase: Phase;
  attempt: 1 | 2;
  outcome: DrillOutcome | null;
  /** Full FEN currently shown. */
  boardFen: string;
  lastMove?: [string, string];
  resolvedUci: string | null;
  lastWrongUci: string | null;
  bounce: number;
  stats: DrillSummary;
}

const EMPTY_STATS: DrillSummary = { reviewed: 0, coldPasses: 0, assistedPasses: 0, fullMisses: 0 };

interface DiffViewState {
  loading: boolean;
  error: string | null;
  result: MoveDiffResult | null;
}

const EMPTY_DIFF_STATE: DiffViewState = { loading: false, error: null, result: null };

type ToBoardFen = (fen: NormalizedFen) => string;

function startNode(base: Session, fen: NormalizedFen | null, queue: NormalizedFen[], toBoardFen: ToBoardFen): Session {
  return {
    ...base,
    queue,
    currentFen: fen,
    serial: base.serial + 1,
    phase: fen ? 'awaiting' : 'complete',
    attempt: 1,
    outcome: null,
    boardFen: fen ? toBoardFen(fen) : base.boardFen,
    lastMove: undefined,
    resolvedUci: null,
    lastWrongUci: null,
  };
}

/** Next node: remaining main pass first, then weak-queue re-drills; complete only when the lock is released. */
function advance(s: Session, toBoardFen: ToBoardFen): Session {
  if (s.queue.length > 0) {
    const [next, ...rest] = s.queue;
    return startNode(s, next!, rest, toBoardFen);
  }
  if (!isSessionComplete(s.weak)) {
    // Prefer a different weak node than the one just played, so re-drills are not back-to-back.
    const entry = s.weak.find((e) => e.nodeFen !== s.currentFen) ?? nextWeakEntry(s.weak)!;
    return startNode(s, entry.nodeFen, [], toBoardFen);
  }
  return startNode(s, null, [], toBoardFen);
}

const ENGINE_UNAVAILABLE = 'The Stockfish diff engine is not available yet.';

/* -------------------------------------------------------------------------- */
/* Component                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * The drill arena: board + 3-tier second-chance protocol + move-diff drawer.
 * Desktop: split pane (board | status & actions). Mobile: board with a thumb-reach bottom action bar.
 */
export function DrillArena({
  repertoire,
  nodes,
  onCardUpdate,
  onSessionComplete,
  diffFn = diffMoves,
  analyzeMultiPvFn = analyzePositionMultiPv,
  onBoardFenChange,
  now = () => new Date(),
}: DrillArenaProps) {
  const [session, setSession] = useState<Session>(() => {
    const list = (nodes ?? dueNodes(repertoire, now())).map((n) => n.fen);
    const [first, ...rest] = list;
    return startNode(
      {
        queue: [],
        currentFen: null,
        serial: 0,
        total: list.length,
        cards: {},
        weak: [],
        phase: 'complete',
        attempt: 1,
        outcome: null,
        boardFen: drillBoardFen(repertoire, repertoire.rootFen),
        resolvedUci: null,
        lastWrongUci: null,
        bounce: 0,
        stats: EMPTY_STATS,
      },
      first ?? null,
      rest,
      (fen) => drillBoardFen(repertoire, fen),
    );
  });
  const [orientation, setOrientation] = useState<Color>(repertoire.color);
  const [sandboxFen, setSandboxFen] = useState<string | null>(null);
  const [sandboxBounce, setSandboxBounce] = useState(0);
  const [engineLinesEnabled, setEngineLinesEnabled] = useState(false);
  const [multiPvResult, setMultiPvResult] = useState<{
    fen: NormalizedFen | null;
    error: string | null;
    lines: MultiPvLine[];
  }>({ fen: null, error: null, lines: [] });
  // Per-node UI state is tagged with the node's `session.serial`: state from an earlier node reads
  // as empty, so nothing needs resetting (no setState inside an effect) when the node changes.
  const [promoState, setPromoState] = useState<{ serial: number; orig: string; dest: string } | null>(null);
  const [diffOpenSerial, setDiffOpenSerial] = useState<number | null>(null);
  const [diffStateRaw, setDiffStateRaw] = useState<DiffViewState & { serial: number }>({
    ...EMPTY_DIFF_STATE,
    serial: -1,
  });
  const promo = promoState?.serial === session.serial ? promoState : null;
  const setPromo = (next: { orig: string; dest: string } | null) =>
    setPromoState(next ? { ...next, serial: session.serial } : null);
  const diffOpen = diffOpenSerial === session.serial;
  const setDiffOpen = (open: boolean) => setDiffOpenSerial(open ? session.serial : null);
  const diffState: DiffViewState = diffStateRaw.serial === session.serial ? diffStateRaw : EMPTY_DIFF_STATE;
  const setDiffState = (next: DiffViewState) => setDiffStateRaw({ ...next, serial: session.serial });
  // Set to the real start time by the per-node effect below (no impure call during render).
  const startedAt = useRef(0);
  const diffRequest = useRef(0);
  const diffCache = useRef(new Map<string, MoveDiffResult>());
  const multiPvCache = useRef(new Map<NormalizedFen, MultiPvLine[]>());
  const completedRef = useRef(false);

  const node: RepertoireNode | null = useMemo(() => {
    if (!session.currentFen) return null;
    const base = repertoire.nodes[session.currentFen];
    if (!base) return null;
    const card = session.cards[session.currentFen] ?? base.card;
    return card ? { ...base, card } : base;
  }, [repertoire, session.currentFen, session.cards]);

  // New node: restart the answer clock and invalidate in-flight diff requests. (Drawer, diff and
  // promotion state are keyed by `session.serial`, so they clear themselves.)
  useEffect(() => {
    startedAt.current = Date.now();
    diffRequest.current += 1;
  }, [session.serial]);

  // Fire completion exactly once.
  useEffect(() => {
    if (session.phase === 'complete' && !completedRef.current) {
      completedRef.current = true;
      onSessionComplete?.(session.stats);
    }
  }, [session.phase, session.stats, onSessionComplete]);

  /* ----------------------------- grading flow ----------------------------- */

  const bounceBack = () => setSession((s) => ({ ...s, bounce: s.bounce + 1 }));

  const grade = (playedUci: string | null) => {
    if (!node) return;
    const out = gradeAttempt({
      node,
      repertoireId: repertoire.id,
      attemptNumber: session.attempt,
      playedUci,
      elapsedMs: Date.now() - startedAt.current,
      sessionWeakQueue: session.weak,
      now: now(),
    });
    if (out.card) onCardUpdate?.(out.card);

    setSession((s) => {
      const cards = out.card && s.currentFen ? { ...s.cards, [s.currentFen]: out.card } : s.cards;
      const common = { ...s, cards, weak: out.sessionWeakQueue, outcome: out };
      const wrongUci = playedUci && !out.correct ? playedUci : s.lastWrongUci;
      switch (out.status) {
        case 'cold-pass':
        case 'assisted-pass': {
          const after = playedUci ? applyUci(s.boardFen, playedUci) : null;
          return {
            ...common,
            phase: 'resolved',
            boardFen: after ?? s.boardFen,
            lastMove: playedUci ? [playedUci.slice(0, 2), playedUci.slice(2, 4)] : undefined,
            resolvedUci: playedUci,
            stats: {
              ...s.stats,
              reviewed: s.stats.reviewed + 1,
              coldPasses: s.stats.coldPasses + (out.status === 'cold-pass' ? 1 : 0),
              assistedPasses: s.stats.assistedPasses + (out.status === 'assisted-pass' ? 1 : 0),
            },
          };
        }
        case 'second-chance-hint':
          return { ...common, phase: 'hint', attempt: 2, lastWrongUci: wrongUci, bounce: s.bounce + 1 };
        case 'full-miss':
          return {
            ...common,
            phase: 'forced',
            lastWrongUci: wrongUci,
            bounce: s.bounce + 1,
            stats: { ...s.stats, reviewed: s.stats.reviewed + 1, fullMisses: s.stats.fullMisses + 1 },
          };
      }
    });
  };

  const commitMove = (uci: string) => {
    if (!node) return;
    if (session.phase === 'forced') {
      const book = session.outcome?.bookMoveUci ?? primaryEdge(node).uci;
      if (uci !== book) return bounceBack();
      const after = applyUci(session.boardFen, uci);
      setSession((s) => ({
        ...s,
        phase: 'resolved',
        boardFen: after ?? s.boardFen,
        lastMove: [uci.slice(0, 2), uci.slice(2, 4)],
        resolvedUci: uci,
      }));
      return;
    }
    if (session.phase === 'awaiting' || session.phase === 'hint') grade(uci);
  };

  const commitSandbox = (uci: string) => {
    setSandboxFen((fen) => (fen ? (applyUci(fen, uci) ?? fen) : fen));
    setSandboxBounce((b) => b + 1);
  };

  const handleBoardMove = (orig: string, dest: string) => {
    const fen = sandboxFen ?? session.boardFen;
    if (isPromotionMove(fen, orig, dest)) {
      setPromo({ orig, dest });
      return;
    }
    const uci = `${orig}${dest}`;
    if (sandboxFen) commitSandbox(uci);
    else commitMove(uci);
  };

  const choosePromotion = (piece: 'q' | 'r' | 'b' | 'n' | null) => {
    const p = promo;
    setPromo(null);
    if (!p) return;
    if (!piece) {
      if (sandboxFen) setSandboxBounce((b) => b + 1);
      else bounceBack();
      return;
    }
    const uci = `${p.orig}${p.dest}${piece}`;
    if (sandboxFen) commitSandbox(uci);
    else commitMove(uci);
  };

  /* -------------------------------- actions -------------------------------- */

  const onHint = () => {
    if (session.phase === 'awaiting') grade(null); // Hint = forfeited cold attempt
  };

  const onNext = () => {
    if (session.phase !== 'resolved') return;
    setSession((s) => advance(s, (fen) => drillBoardFen(repertoire, fen)));
  };

  const onWhy = async () => {
    if (!node || !session.lastWrongUci) return;
    const book = primaryEdge(node).uci;
    const user = session.lastWrongUci;
    const key = `${node.fen}|${user}|${book}`;
    const request = ++diffRequest.current;
    setDiffOpen(true);
    const cached = diffCache.current.get(key);
    if (cached) return setDiffState({ loading: false, error: null, result: cached });
    setDiffState({ loading: true, error: null, result: null });
    try {
      const result = await diffFn(node.fen, user, book, { plies: 4 });
      diffCache.current.set(key, result);
      if (request === diffRequest.current) setDiffState({ loading: false, error: null, result });
    } catch (e) {
      if (request !== diffRequest.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      setDiffState({
        loading: false,
        error: msg.startsWith('not implemented') ? ENGINE_UNAVAILABLE : `Analysis failed: ${msg}`,
        result: null,
      });
    }
  };

  const onSandbox = () => {
    setPromo(null);
    setDiffOpen(false);
    setSandboxFen((cur) => (cur ? null : session.boardFen));
  };

  /* ------------------------------ derived view ------------------------------ */

  const outcome = session.outcome;
  const inSandbox = sandboxFen !== null;
  const displayFen = inSandbox ? sandboxFen : diffOpen && node ? drillBoardFen(repertoire, node.fen) : session.boardFen;
  const normalizedDisplayFen = useMemo(() => normalizeFen(displayFen), [displayFen]);
  const showEnginePanel = inSandbox || engineLinesEnabled;

  // Notify parent (VariationTree) when board FEN changes so tree follows active moves.
  useEffect(() => {
    if (session.phase === 'complete') return;
    onBoardFenChange?.(normalizedDisplayFen);
  }, [normalizedDisplayFen, session.phase, onBoardFenChange]);

  // Run live Stockfish Multi-PV (3 lines) whenever Sandbox Mode or Engine Lines is active.
  useEffect(() => {
    if (!showEnginePanel || session.phase === 'complete') return;
    const cached = multiPvCache.current.get(normalizedDisplayFen);
    let cancelled = false;
    if (cached) {
      Promise.resolve(cached).then((lines) => {
        if (!cancelled) {
          setMultiPvResult({ fen: normalizedDisplayFen, error: null, lines });
        }
      });
      return () => {
        cancelled = true;
      };
    }

    const controller = new AbortController();
    void analyzeMultiPvFn(displayFen, 12, 3, { signal: controller.signal })
      .then((lines) => {
        if (cancelled) return;
        multiPvCache.current.set(normalizedDisplayFen, lines);
        setMultiPvResult({ fen: normalizedDisplayFen, error: null, lines });
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        setMultiPvResult({
          fen: normalizedDisplayFen,
          error: `Analysis unavailable: ${msg}`,
          lines: [],
        });
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [showEnginePanel, session.phase, displayFen, normalizedDisplayFen, analyzeMultiPvFn]);

  const activeMultiPvLines = useMemo(() => {
    if (!showEnginePanel || multiPvResult.fen !== normalizedDisplayFen) return [];
    return multiPvResult.lines;
  }, [showEnginePanel, multiPvResult, normalizedDisplayFen]);

  const multiPvLoading =
    showEnginePanel &&
    session.phase !== 'complete' &&
    multiPvResult.fen !== normalizedDisplayFen;

  const handlePlayPvSequence = (pvUci: string[], upToIndex: number) => {
    let cur = toFullFen(displayFen);
    for (const uci of pvUci.slice(0, upToIndex + 1)) {
      const next = applyUci(cur, uci);
      if (!next) break;
      cur = next;
    }
    setPromo(null);
    setDiffOpen(false);
    setSandboxFen(cur);
    setSandboxBounce((b) => b + 1);
  };

  const handleResetToDrillPosition = () => {
    setPromo(null);
    setDiffOpen(false);
    if (inSandbox) {
      setSandboxFen(session.boardFen);
      setSandboxBounce((b) => b + 1);
    }
  };

  const dests = useMemo(() => {
    if (sandboxFen) return legalDests(sandboxFen);
    if (!node || diffOpen) return undefined;
    if (session.phase === 'forced') return destsForUci(session.outcome?.bookMoveUci ?? primaryEdge(node).uci);
    if (session.phase === 'awaiting' || session.phase === 'hint') return legalDests(session.boardFen);
    return undefined;
  }, [sandboxFen, node, diffOpen, session.phase, session.outcome, session.boardFen]);

  const diff = diffState.result;
  const showingDiff = diffOpen && !inSandbox;

  const shapes = useMemo(() => {
    const pvArrows = showEnginePanel ? activeMultiPvLines.map((l) => l.pvUci[0]) : undefined;
    if (inSandbox) {
      return buildAutoShapes({ enginePvMovesUci: pvArrows });
    }
    if (!node) return [];
    const annotationEdge =
      session.phase === 'resolved'
        ? findBookEdge(node, session.resolvedUci)
        : session.phase === 'forced'
          ? primaryEdge(node)
          : undefined;
    return buildAutoShapes({
      annotation: annotationEdge?.annotations,
      bookMoveUci:
        showingDiff || session.phase === 'forced' ? (outcome?.reveal?.bookMoveUci ?? primaryEdge(node).uci) : null,
      refutationMoveUci: showingDiff ? diff?.refutationMoveUci : null,
      enginePvMovesUci: pvArrows,
    });
  }, [
    showEnginePanel,
    activeMultiPvLines,
    inSandbox,
    node,
    session.phase,
    session.resolvedUci,
    showingDiff,
    outcome,
    diff,
  ]);

  const highlights = useMemo<SquareHighlight[]>(() => {
    if (inSandbox) return [];
    const hint = session.phase === 'hint' && !showingDiff ? hintHighlight(outcome?.hintOriginSquare) : [];
    return [...hint, ...(showingDiff ? diffToHighlights(diff?.squareDiffs) : [])];
  }, [inSandbox, session.phase, showingDiff, outcome, diff]);

  const status = describe(session, inSandbox);
  const bookComment =
    session.phase === 'forced'
      ? outcome?.reveal?.comment
      : session.phase === 'resolved' && node
        ? findBookEdge(node, session.resolvedUci)?.comment
        : undefined;

  /* --------------------------------- render --------------------------------- */

  if (session.phase === 'complete') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-neutral-950 p-6 text-neutral-100">
        <section data-testid="session-complete" className="w-full max-w-md space-y-4 rounded-2xl bg-neutral-900 p-6 ring-1 ring-white/10">
          <h1 className="text-2xl font-bold">
            {session.stats.reviewed === 0 ? 'Nothing to drill right now' : 'Session complete'}
          </h1>
          {session.stats.reviewed > 0 && (
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <Stat label="Reviewed" value={session.stats.reviewed} />
              <Stat label="Cold passes" value={session.stats.coldPasses} />
              <Stat label="Assisted" value={session.stats.assistedPasses} />
              <Stat label="Full misses" value={session.stats.fullMisses} />
            </dl>
          )}
          <p className="text-sm text-neutral-300">
            {session.stats.reviewed === 0
              ? 'No trainable positions are due in this repertoire.'
              : 'Every weak position was cleared with cold first-try passes.'}
          </p>
        </section>
      </div>
    );
  }

  const done = session.stats.reviewed;
  const position = Math.min(done + (session.phase === 'resolved' ? 0 : 1), Math.max(session.total, 1));

  return (
    <div className="min-h-screen bg-neutral-950 pb-36 text-neutral-100 lg:min-h-0 lg:pb-2">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 p-3 lg:flex-row lg:items-start lg:gap-5 lg:px-2 lg:py-2">
        {/* Board pane */}
        <section
          className="w-full lg:w-[min(64vh,430px)] lg:flex-none xl:w-[min(70vh,520px)]"
          aria-label="Board"
        >
          <ChessgroundBoard
            fen={displayFen}
            orientation={orientation}
            dests={dests}
            lastMove={showingDiff || inSandbox ? undefined : session.lastMove}
            shapes={shapes}
            highlights={highlights}
            resetToken={inSandbox ? sandboxBounce : session.bounce}
            onMove={handleBoardMove}
            className="overflow-hidden rounded-lg shadow-xl"
          >
            {promo && (
              <div className="absolute inset-0 z-[5] flex items-center justify-center bg-black/60" role="dialog" aria-label="Choose promotion piece">
                <div className="flex gap-2 rounded-xl bg-neutral-900 p-3">
                  {(['q', 'r', 'b', 'n'] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      aria-label={`Promote to ${{ q: 'queen', r: 'rook', b: 'bishop', n: 'knight' }[p]}`}
                      onClick={() => choosePromotion(p)}
                      className="h-14 w-14 rounded-lg bg-white/10 text-2xl font-bold uppercase hover:bg-white/20"
                    >
                      {p}
                    </button>
                  ))}
                  <button type="button" onClick={() => choosePromotion(null)} className="rounded-lg px-3 text-sm text-neutral-300 hover:bg-white/10">
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </ChessgroundBoard>
        </section>

        {/* Side pane */}
        <section className="flex min-w-0 flex-1 flex-col gap-3" aria-label="Drill status">
          <header className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="truncate text-lg font-semibold">{repertoire.name}</h1>
            <div className="flex items-center gap-2">
              <button
                type="button"
                data-testid="toggle-engine-lines-btn"
                aria-pressed={showEnginePanel}
                onClick={() => setEngineLinesEnabled((v) => !v)}
                className={clsx(
                  'inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium ring-1 transition',
                  showEnginePanel
                    ? 'bg-sky-600/25 text-sky-200 ring-sky-400/50'
                    : 'bg-white/5 text-neutral-300 ring-white/10 hover:bg-white/10',
                )}
              >
                <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Engine Lines (MultiPV 3)</span>
              </button>
              <span className="text-sm text-neutral-400" data-testid="progress">
                {position} / {session.total}
              </span>
            </div>
          </header>

          <div
            role="status"
            aria-live="polite"
            data-testid="status-panel"
            className={clsx(
              'rounded-xl p-4 ring-1',
              status.tone === 'good' && 'bg-emerald-950/50 ring-emerald-400/30',
              status.tone === 'warn' && 'bg-amber-950/50 ring-amber-400/30',
              status.tone === 'bad' && 'bg-red-950/50 ring-red-400/30',
              status.tone === 'info' && 'bg-white/5 ring-white/10',
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-medium" data-testid="status-title">{status.title}</p>
              {inSandbox && (
                <span className="rounded-full bg-amber-500/90 px-2.5 py-0.5 text-[11px] font-semibold text-black">
                  Sandbox — moves are not graded
                </span>
              )}
            </div>
            {status.detail && <p className="mt-1 text-sm text-neutral-300">{status.detail}</p>}
            {bookComment && (
              <p className="mt-2 rounded-lg bg-black/30 p-3 text-sm italic text-neutral-100" data-testid="book-comment">
                {bookComment}
              </p>
            )}
          </div>

          {session.weak.length > 0 && (
            <div className="rounded-xl bg-white/5 p-3 text-sm ring-1 ring-white/10" data-testid="weak-queue">
              <div className="font-medium">
                Cold re-drill queue: <span data-testid="weak-count">{session.weak.length}</span>
              </div>
              <p className="text-xs text-neutral-400">
                The session can&apos;t finish until each of these is passed cold on the first try.
              </p>
            </div>
          )}

          <ActionBar
            onHint={onHint}
            onWhy={onWhy}
            onSandbox={onSandbox}
            onFlip={() => setOrientation((o) => (o === 'w' ? 'b' : 'w'))}
            onNext={onNext}
            hintDisabled={inSandbox || session.phase !== 'awaiting'}
            whyDisabled={inSandbox || session.lastWrongUci === null}
            nextDisabled={inSandbox || session.phase !== 'resolved'}
            nextPrimary={!inSandbox && session.phase === 'resolved'}
            sandboxActive={inSandbox}
          />

          {showEnginePanel && (
            <StockfishAnalysisPanel
              fen={displayFen}
              loading={multiPvLoading}
              error={multiPvResult.fen === normalizedDisplayFen ? multiPvResult.error : null}
              lines={activeMultiPvLines}
              inSandbox={inSandbox}
              canResetToDrill={inSandbox && normalizeFen(sandboxFen) !== normalizeFen(session.boardFen)}
              onPlayMove={handlePlayPvSequence}
              onResetToDrill={handleResetToDrillPosition}
            />
          )}
        </section>
      </div>

      <MoveDiffDrawer
        open={showingDiff}
        onClose={() => setDiffOpen(false)}
        fen={drillBoardFen(repertoire, node?.fen ?? repertoire.rootFen)}
        loading={diffState.loading}
        error={diffState.error}
        diff={diff}
      />
    </div>
  );
}

function formatEngineEval(evalCp: number, mate?: number): string {
  if (mate !== undefined) {
    return mate > 0 ? `M${mate}` : `−M${Math.abs(mate)}`;
  }
  const pawns = (Math.abs(evalCp) / 100).toFixed(2);
  if (evalCp > 0) return `+${pawns}`;
  if (evalCp < 0) return `−${pawns}`;
  return '0.00';
}

function evalBarWhitePercent(topLine: MultiPvLine | undefined): number {
  if (!topLine) return 50;
  if (topLine.mate !== undefined) {
    return topLine.mate > 0 ? 96 : 4;
  }
  return Math.min(95, Math.max(5, 50 + topLine.evalCp / 12));
}

function StockfishAnalysisPanel({
  fen,
  loading,
  error,
  lines,
  inSandbox,
  canResetToDrill,
  onPlayMove,
  onResetToDrill,
}: {
  fen: string;
  loading: boolean;
  error: string | null;
  lines: MultiPvLine[];
  inSandbox: boolean;
  canResetToDrill: boolean;
  onPlayMove: (pvUci: string[], upToIndex: number) => void;
  onResetToDrill: () => void;
}) {
  const topLine = lines[0];
  const whitePct = evalBarWhitePercent(topLine);
  const topLabel = topLine ? formatEngineEval(topLine.evalCp, topLine.mate) : '0.00';
  const fenParts = fen.trim().split(/\s+/);
  const startTurn: Color = fenParts[1] === 'b' ? 'b' : 'w';
  const startFullmove = Math.max(1, Number(fenParts[5] ?? 1) || 1);

  return (
    <section
      aria-label="Stockfish Analysis"
      data-testid="stockfish-analysis-panel"
      className="space-y-2.5 rounded-xl bg-neutral-900 p-3.5 text-xs ring-1 ring-sky-400/30"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-sky-200">Stockfish Multi-PV</span>
          <span
            data-testid="eval-score-badge"
            className={clsx(
              'rounded px-1.5 py-0.5 font-mono text-[11px] font-bold',
              (topLine?.evalCp ?? 0) >= 0
                ? 'bg-neutral-100 text-neutral-950'
                : 'bg-neutral-800 text-neutral-100 ring-1 ring-white/20',
            )}
          >
            {loading && lines.length === 0 ? '…' : topLabel}
          </span>
        </div>

        <button
          type="button"
          data-testid="reset-to-drill-btn"
          disabled={!inSandbox && !canResetToDrill}
          onClick={onResetToDrill}
          className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-1 text-[11px] font-medium text-neutral-100 hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RotateCcw className="h-3 w-3" aria-hidden="true" />
          Reset to Drill Position
        </button>
      </div>

      {/* Visual Evaluation Bar */}
      <div
        data-testid="eval-bar"
        role="meter"
        aria-label="Engine evaluation bar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(whitePct)}
        className="relative h-3 w-full overflow-hidden rounded-full bg-neutral-800 ring-1 ring-white/15"
      >
        <div
          className="h-full bg-neutral-100 transition-[width] duration-300"
          style={{ width: `${whitePct}%` }}
        />
      </div>

      {loading && lines.length === 0 && (
        <p className="text-[11px] text-neutral-400" data-testid="multipv-loading">
          Evaluating position (MultiPV 3)…
        </p>
      )}

      {error && (
        <p role="alert" className="text-[11px] text-amber-300">
          {error}
        </p>
      )}

      {lines.length > 0 && (
        <div className="space-y-1.5">
          {lines.map((line) => {
            const evalText = formatEngineEval(line.evalCp, line.mate);
            return (
              <div
                key={line.rank}
                data-testid={`multipv-line-${line.rank}`}
                className={clsx(
                  'flex flex-wrap items-center gap-1.5 rounded-lg px-2 py-1.5 ring-1',
                  line.rank === 1
                    ? 'bg-sky-500/10 ring-sky-400/40'
                    : 'bg-neutral-950/70 ring-white/10',
                )}
              >
                <span
                  className={clsx(
                    'rounded px-1.5 py-0.5 font-mono text-[10px] font-bold',
                    line.rank === 1
                      ? 'bg-sky-500 text-neutral-950'
                      : 'bg-white/10 text-neutral-300',
                  )}
                >
                  #{line.rank}
                </span>
                <span className="min-w-[3rem] font-mono text-[11px] font-semibold text-neutral-200">
                  {evalText}
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  {line.pvSan.slice(0, 6).map((san, idx) => {
                    const plyOffset = startTurn === 'b' ? idx + 1 : idx;
                    const moveNo = startFullmove + Math.floor(plyOffset / 2);
                    const isWhiteMove = plyOffset % 2 === 0;
                    const prefix = isWhiteMove
                      ? `${moveNo}.`
                      : idx === 0
                        ? `${moveNo}...`
                        : '';
                    return (
                      <button
                        key={`${line.rank}-${idx}-${san}`}
                        type="button"
                        data-testid={`pv-move-${line.rank}-${idx}`}
                        onClick={() => onPlayMove(line.pvUci, idx)}
                        title={`Explore ${san} on board`}
                        className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-[11px] text-neutral-100 hover:bg-sky-500/30 hover:text-white"
                      >
                        {prefix ? `${prefix} ${san}` : san}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg bg-white/5 p-3">
      <dt className="text-xs text-neutral-400">{label}</dt>
      <dd className="text-xl font-semibold">{value}</dd>
    </div>
  );
}

interface StatusView {
  title: string;
  detail?: string;
  tone: 'info' | 'good' | 'warn' | 'bad';
}

function describe(s: Session, sandbox: boolean): StatusView {
  if (sandbox) {
    return { title: 'Sandbox mode', detail: 'Explore freely from this position. Nothing here is graded.', tone: 'info' };
  }
  const o = s.outcome;
  switch (s.phase) {
    case 'awaiting':
      return {
        title: s.weak.some((e) => e.nodeFen === s.currentFen) ? 'Cold re-drill — play it from memory' : 'Your move',
        detail: 'Play the book move. Drag a piece or tap it, then tap its destination.',
        tone: 'info',
      };
    case 'hint':
      return {
        title: 'Not quite — one more try',
        detail: 'The pulsing square is the piece to move. A correct second try still counts as assisted recall.',
        tone: 'warn',
      };
    case 'forced':
      return {
        title: 'Missed — play the green move to continue',
        detail: `Graded Again. You'll need ${s.weak.find((e) => e.nodeFen === s.currentFen)?.requiredColdHits ?? 2} cold passes on this position.`,
        tone: 'bad',
      };
    case 'resolved':
      if (o?.status === 'assisted-pass') {
        return {
          title: 'Correct, with a hint',
          detail: 'Graded Again so cue-dependent recall does not inflate your schedule. You will re-drill this one cold.',
          tone: 'warn',
        };
      }
      if (o?.status === 'cold-pass') {
        return { title: o.fsrsRatingApplied === 4 ? 'Correct — Easy!' : 'Correct!', detail: 'Cold first-try pass.', tone: 'good' };
      }
      return { title: 'Done', detail: 'Press Next to continue.', tone: 'info' };
    default:
      return { title: '', tone: 'info' };
  }
}

export default DrillArena;
