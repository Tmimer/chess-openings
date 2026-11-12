import { useEffect, useMemo, useRef, useState } from 'react';
import { clsx } from 'clsx';
import { diffMoves } from '../../core/stockfishDiffEngine';
import {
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

function startNode(base: Session, fen: NormalizedFen | null, queue: NormalizedFen[]): Session {
  return {
    ...base,
    queue,
    currentFen: fen,
    serial: base.serial + 1,
    phase: fen ? 'awaiting' : 'complete',
    attempt: 1,
    outcome: null,
    boardFen: fen ? toFullFen(fen) : base.boardFen,
    lastMove: undefined,
    resolvedUci: null,
    lastWrongUci: null,
  };
}

/** Next node: remaining main pass first, then weak-queue re-drills; complete only when the lock is released. */
function advance(s: Session): Session {
  if (s.queue.length > 0) {
    const [next, ...rest] = s.queue;
    return startNode(s, next!, rest);
  }
  if (!isSessionComplete(s.weak)) {
    // Prefer a different weak node than the one just played, so re-drills are not back-to-back.
    const entry = s.weak.find((e) => e.nodeFen !== s.currentFen) ?? nextWeakEntry(s.weak)!;
    return startNode(s, entry.nodeFen, []);
  }
  return startNode(s, null, []);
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
        boardFen: toFullFen(repertoire.rootFen),
        resolvedUci: null,
        lastWrongUci: null,
        bounce: 0,
        stats: EMPTY_STATS,
      },
      first ?? null,
      rest,
    );
  });
  const [orientation, setOrientation] = useState<Color>(repertoire.color);
  const [sandboxFen, setSandboxFen] = useState<string | null>(null);
  const [sandboxBounce, setSandboxBounce] = useState(0);
  const [promo, setPromo] = useState<{ orig: string; dest: string } | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffState, setDiffState] = useState<{ loading: boolean; error: string | null; result: MoveDiffResult | null }>(
    { loading: false, error: null, result: null },
  );
  const startedAt = useRef(Date.now());
  const diffRequest = useRef(0);
  const diffCache = useRef(new Map<string, MoveDiffResult>());
  const completedRef = useRef(false);

  const node: RepertoireNode | null = useMemo(() => {
    if (!session.currentFen) return null;
    const base = repertoire.nodes[session.currentFen];
    if (!base) return null;
    const card = session.cards[session.currentFen] ?? base.card;
    return card ? { ...base, card } : base;
  }, [repertoire, session.currentFen, session.cards]);

  // Reset per-node UI state whenever the current node changes.
  useEffect(() => {
    startedAt.current = Date.now();
    diffRequest.current += 1;
    setDiffOpen(false);
    setDiffState({ loading: false, error: null, result: null });
    setPromo(null);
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
    setSession((s) => advance(s));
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
  const displayFen = inSandbox ? sandboxFen : diffOpen && node ? toFullFen(node.fen) : session.boardFen;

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
    if (inSandbox || !node) return [];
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
    });
  }, [inSandbox, node, session.phase, session.resolvedUci, showingDiff, outcome, diff]);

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
    <div className="min-h-screen bg-neutral-950 pb-24 text-neutral-100 lg:pb-0">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 p-3 lg:flex-row lg:items-start lg:gap-6 lg:p-6">
        {/* Board pane */}
        <section className="w-full lg:w-[min(80vh,720px)] lg:flex-none" aria-label="Board">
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
            {inSandbox && (
              <div className="absolute left-2 top-2 z-[4] rounded-full bg-amber-500 px-3 py-1 text-xs font-semibold text-black">
                Sandbox — moves are not graded
              </div>
            )}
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
          <header className="flex items-baseline justify-between">
            <h1 className="truncate text-lg font-semibold">{repertoire.name}</h1>
            <span className="text-sm text-neutral-400" data-testid="progress">
              {position} / {session.total}
            </span>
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
            <p className="font-medium" data-testid="status-title">{status.title}</p>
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
        </section>
      </div>

      <MoveDiffDrawer
        open={showingDiff}
        onClose={() => setDiffOpen(false)}
        fen={node?.fen ?? repertoire.rootFen}
        loading={diffState.loading}
        error={diffState.error}
        diff={diff}
      />
    </div>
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
