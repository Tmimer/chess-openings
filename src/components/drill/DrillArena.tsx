import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { clsx } from 'clsx';
import {
  AlertCircle,
  Cpu,
  Eye,
  EyeOff,
  FlaskConical,
  ListPlus,
  RotateCcw,
  SlidersHorizontal,
  Timer,
  Undo2,
  Volume2,
  VolumeX,
  Zap,
} from 'lucide-react';
import { normalizeFen } from '../../core/pgnCompiler';
import { analyzePositionMultiPv, diffMoves } from '../../core/stockfishDiffEngine';
import type { MultiPvLine } from '../../core/stockfishDiffEngine';
import {
  drillBoardFen,
  dueNodes,
  findBookEdge,
  findLeadInMove,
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
import { applyUci, destsForUci, isPromotionMove, legalDests, pvToSan, toFullFen } from '../board/chessUtils';
import { buildAutoShapes, diffToHighlights, hintHighlight } from '../board/shapes';
import type { SquareHighlight } from '../board/shapes';
import { findSanPathToFen } from '../../core/lichessAutoBuilder';
import { addLineToRepertoire } from '../tree/repertoireEdits';
import { ActionBar } from './ActionBar';
import {
  findSandboxAnnotationEdge,
  formatNagBadges,
  readShowLegalMoveHints,
  writeShowLegalMoveHints,
} from './annotationUtils';
import { MoveDiffDrawer } from './MoveDiffDrawer';
import { isCapture, playSound, readSoundMuted, writeSoundMuted } from './sounds';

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
  /**
   * Show a repertoire position on the board (e.g. a move clicked in the Variation Tree). Each new `token`
   * opens Sandbox Mode at `fen`; the drill underneath is kept and resumes when Sandbox Mode is closed.
   */
  previewRequest?: { fen: NormalizedFen; token: number } | null;
  /** Called when the user adds a Sandbox line to the repertoire. Omit to hide the "Add line" action. */
  onRepertoireEdit?: (repertoire: Repertoire) => void;
  /**
   * Called with a key of the current position while its answer must not be shown anywhere (zero-hint recall),
   * and with `null` once it may. The tree next to the board hides its moves accordingly.
   */
  onRecallChange?: (key: string | null) => void;
  /** How long the opponent's lead-in move is shown before each drill position (ms). `0` disables it. */
  leadInMs?: number;
  /** Clock for FSRS reviews. */
  now?: () => Date;
}

interface SandboxState {
  /** Full FEN the sandbox line starts from. */
  startFen: string;
  /** Moves played from `startFen` (UCI). */
  moves: string[];
  /** Undone moves for instant ArrowRight redo navigation. */
  redoMoves: string[];
  /** Full FEN currently shown. */
  fen: string;
  origin: 'drill' | 'tree';
}

function sandboxAt(fen: string, origin: SandboxState['origin']): SandboxState {
  const full = toFullFen(fen);
  return { startFen: full, moves: [], redoMoves: [], fen: full, origin };
}

/**
 * Sandbox at a position picked in the tree. It starts at the repertoire's root with the moves that lead to the
 * position already played, so stepping back follows the line.
 */
function sandboxFromTree(repertoire: Repertoire, fen: NormalizedFen): SandboxState {
  const path = findSanPathToFen(repertoire, fen).map((step) => step.uci);
  const startFen = drillBoardFen(repertoire, repertoire.rootFen);
  const replayed = replaySandbox(startFen, path);
  return normalizeFen(replayed.fen) === fen
    ? { startFen, ...replayed, redoMoves: [], origin: 'tree' }
    : sandboxAt(drillBoardFen(repertoire, fen), 'tree'); // not connected to the root
}

/** Replay `moves` from `startFen`, keeping only the legal prefix. */
function replaySandbox(startFen: string, moves: readonly string[]): { fen: string; moves: string[] } {
  let fen = startFen;
  const kept: string[] = [];
  for (const uci of moves) {
    const next = applyUci(fen, uci);
    if (!next) break;
    fen = next;
    kept.push(uci);
  }
  return { fen, moves: kept };
}

const isTypingTarget = (target: EventTarget | null): boolean => {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable === true;
};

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
  /** While set, the board shows this position (before the opponent's lead-in move) and input is locked. */
  leadInFen: string | null;
  lastMove?: [string, string];
  resolvedUci: string | null;
  lastWrongUci: string | null;
  lastElapsedMs: number | null;
  wrongFlashToken: number;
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

interface BoardStart {
  boardFen: string;
  leadInFen: string | null;
  lastMove?: [string, string];
}

type ToBoardFen = (fen: NormalizedFen) => BoardStart;

/** Board for a drill node, with the opponent's lead-in move (shown animated first) when there is one. */
function boardStartFor(repertoire: Repertoire, fen: NormalizedFen, leadInMs: number): BoardStart {
  const boardFen = drillBoardFen(repertoire, fen);
  const lead = findLeadInMove(repertoire, fen);
  if (!lead) return { boardFen, leadInFen: null };
  return {
    boardFen,
    leadInFen: leadInMs > 0 ? drillBoardFen(repertoire, lead.fromFen) : null,
    lastMove: [lead.uci.slice(0, 2), lead.uci.slice(2, 4)],
  };
}

function startNode(base: Session, fen: NormalizedFen | null, queue: NormalizedFen[], toBoardFen: ToBoardFen): Session {
  const start = fen ? toBoardFen(fen) : null;
  return {
    ...base,
    queue,
    currentFen: fen,
    serial: base.serial + 1,
    phase: fen ? 'awaiting' : 'complete',
    attempt: 1,
    outcome: null,
    boardFen: start ? start.boardFen : base.boardFen,
    leadInFen: start ? start.leadInFen : null,
    lastMove: start?.lastMove,
    resolvedUci: null,
    lastWrongUci: null,
    lastElapsedMs: null,
  };
}

/**
 * Next node: remaining main pass first, then weak-queue re-drills; complete only when the lock is released.
 * Positions that `canDrill` rejects (deleted meanwhile, e.g. by a sync) are dropped: nobody could solve them.
 */
function advance(session: Session, toBoardFen: ToBoardFen, canDrill: (fen: NormalizedFen) => boolean): Session {
  const s: Session = {
    ...session,
    queue: session.queue.filter(canDrill),
    weak: session.weak.filter((e) => canDrill(e.nodeFen)),
  };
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
  previewRequest,
  onRepertoireEdit,
  onRecallChange,
  leadInMs = 450,
  now = () => new Date(),
}: DrillArenaProps) {
  const toBoard: ToBoardFen = (fen) => boardStartFor(repertoire, fen, leadInMs);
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
        leadInFen: null,
        resolvedUci: null,
        lastWrongUci: null,
        lastElapsedMs: null,
        wrongFlashToken: 0,
        bounce: 0,
        stats: EMPTY_STATS,
      },
      first ?? null,
      rest,
      toBoard,
    );
  });
  const canDrill = (fen: NormalizedFen): boolean => (repertoire.nodes[fen]?.edges.length ?? 0) > 0;
  // The position on the board was deleted from the repertoire: move on (state adjusted during render).
  if (session.currentFen && !canDrill(session.currentFen)) {
    setSession((s) => (s.currentFen && !canDrill(s.currentFen) ? advance(s, toBoard, canDrill) : s));
  }
  const [orientation, setOrientation] = useState<Color>(repertoire.color);
  const [sandbox, setSandbox] = useState<SandboxState | null>(() =>
    previewRequest && repertoire.nodes[previewRequest.fen]
      ? sandboxFromTree(repertoire, previewRequest.fen)
      : null,
  );
  const [seenPreviewToken, setSeenPreviewToken] = useState<number | null>(previewRequest?.token ?? null);
  // A new tree preview opens Sandbox Mode at that position (state adjusted during render, not in an effect).
  if (previewRequest && previewRequest.token !== seenPreviewToken) {
    setSeenPreviewToken(previewRequest.token);
    if (repertoire.nodes[previewRequest.fen]) {
      setSandbox(sandboxFromTree(repertoire, previewRequest.fen));
    }
  }
  const sandboxFen = sandbox?.fen ?? null;
  const inSandbox = sandbox !== null;
  const [sandboxBounce, setSandboxBounce] = useState(0);
  const [addLineNote, setAddLineNote] = useState<{ fen: string; text: string } | null>(null);
  const [muted, setMuted] = useState<boolean>(() => readSoundMuted());
  const [showLegalMoveHints, setShowLegalMoveHints] = useState<boolean>(() =>
    readShowLegalMoveHints(),
  );
  const [drillSettingsOpen, setDrillSettingsOpen] = useState<boolean>(false);
  const [showSquareDiffOverlay, setShowSquareDiffOverlay] = useState<boolean>(true);
  const [engineLinesEnabled, setEngineLinesEnabled] = useState(false);
  const [multiPvResult, setMultiPvResult] = useState<{
    fen: NormalizedFen | null;
    error: string | null;
    lines: MultiPvLine[];
    cancelledPrevious: boolean;
  }>({ fen: null, error: null, lines: [], cancelledPrevious: false });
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
  const diffAbort = useRef<AbortController | null>(null);
  const diffCache = useRef(new Map<string, MoveDiffResult>());
  const multiPvCache = useRef(new Map<NormalizedFen, MultiPvLine[]>());
  const multiPvInFlightRef = useRef<boolean>(false);
  const completedRef = useRef(false);

  const node: RepertoireNode | null = useMemo(() => {
    if (!session.currentFen) return null;
    const base = repertoire.nodes[session.currentFen];
    if (!base) return null;
    const reviewed = session.cards[session.currentFen];
    if (!reviewed) return base;
    // A sync may have brought a later review from another device. The cold-pass streak is this session's own.
    const isBehind = base.card !== undefined && base.card.lastReviewMs > reviewed.lastReviewMs;
    const card = isBehind ? { ...base.card!, consecutiveColdHits: reviewed.consecutiveColdHits } : reviewed;
    return { ...base, card };
  }, [repertoire, session.currentFen, session.cards]);

  // New node: restart the answer clock and invalidate in-flight diff requests. (Drawer, diff and
  // promotion state are keyed by `session.serial`, so they clear themselves.) When the node opens with
  // the opponent's lead-in move, play it after `leadInMs`; the clock restarts once it lands.
  const leadInPending = session.leadInFen !== null;
  useEffect(() => {
    startedAt.current = Date.now();
    diffRequest.current += 1;
    diffAbort.current?.abort();
    if (!leadInPending) return;
    const serial = session.serial;
    const timer = setTimeout(() => {
      setSession((s) => (s.serial === serial && s.leadInFen ? { ...s, leadInFen: null } : s));
    }, leadInMs);
    return () => clearTimeout(timer);
  }, [session.serial, leadInPending, leadInMs]);

  useEffect(() => () => diffAbort.current?.abort(), []);

  // Sound for the opponent's move landing (lead-in finished) or a node opening without a lead-in.
  const mutedRef = useRef(muted);
  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);
  const prevLeadIn = useRef<string | null>(null);
  useEffect(() => {
    if (prevLeadIn.current && !session.leadInFen) {
      playSound(isCapture(prevLeadIn.current, session.boardFen) ? 'capture' : 'move', mutedRef.current);
    }
    prevLeadIn.current = session.leadInFen;
  }, [session.leadInFen, session.boardFen]);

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
    const elapsedMs = Math.max(0, Date.now() - startedAt.current);
    const out = gradeAttempt({
      node,
      repertoireId: repertoire.id,
      attemptNumber: session.attempt,
      playedUci,
      elapsedMs,
      sessionWeakQueue: session.weak,
      now: now(),
    });
    if (out.card) onCardUpdate?.(out.card);
    playSound(out.correct ? 'correct' : 'wrong', muted);

    setSession((s) => {
      const cards = out.card && s.currentFen ? { ...s.cards, [s.currentFen]: out.card } : s.cards;
      const common = { ...s, cards, weak: out.sessionWeakQueue, outcome: out };
      // Positions, not attempts: a re-drill of the same one doesn't count again.
      const reviewed = Object.keys(cards).length;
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
            lastElapsedMs: elapsedMs,
            stats: {
              ...s.stats,
              reviewed,
              coldPasses: s.stats.coldPasses + (out.status === 'cold-pass' ? 1 : 0),
              assistedPasses: s.stats.assistedPasses + (out.status === 'assisted-pass' ? 1 : 0),
            },
          };
        }
        case 'second-chance-hint':
          return {
            ...common,
            phase: 'hint',
            attempt: 2,
            lastWrongUci: wrongUci,
            wrongFlashToken: s.wrongFlashToken + 1,
            bounce: s.bounce + 1,
          };
        case 'full-miss':
          return {
            ...common,
            phase: 'forced',
            lastWrongUci: wrongUci,
            wrongFlashToken: s.wrongFlashToken + 1,
            bounce: s.bounce + 1,
            stats: { ...s.stats, reviewed, fullMisses: s.stats.fullMisses + 1 },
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
      if (after) playSound(isCapture(session.boardFen, after) ? 'capture' : 'move', muted);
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
    if (!sandbox) return;
    const next = applyUci(sandbox.fen, uci);
    if (next) {
      playSound(isCapture(sandbox.fen, next) ? 'capture' : 'move', muted);
      setSandbox({ ...sandbox, fen: next, moves: [...sandbox.moves, uci], redoMoves: [] });
    }
    setSandboxBounce((b) => b + 1);
  };

  const sandboxUndo = () => {
    if (!sandbox || sandbox.moves.length === 0) return;
    const undone = sandbox.moves[sandbox.moves.length - 1]!;
    const replayed = replaySandbox(sandbox.startFen, sandbox.moves.slice(0, -1));
    setSandbox({ ...sandbox, ...replayed, redoMoves: [undone, ...sandbox.redoMoves] });
    setSandboxBounce((b) => b + 1);
  };

  const sandboxRedoOrMainline = () => {
    if (!sandbox) return;
    if (sandbox.redoMoves.length > 0) {
      const [nextUci, ...restRedo] = sandbox.redoMoves;
      const nextFen = applyUci(sandbox.fen, nextUci!);
      if (nextFen) {
        playSound(isCapture(sandbox.fen, nextFen) ? 'capture' : 'move', muted);
        setSandbox({
          ...sandbox,
          fen: nextFen,
          moves: [...sandbox.moves, nextUci!],
          redoMoves: restRedo,
        });
        setSandboxBounce((b) => b + 1);
      }
      return;
    }
    // Step forward along the repertoire mainline if available at this FEN
    const repNode = repertoire.nodes[normalizeFen(sandbox.fen)];
    const mainEdge = repNode?.edges[0];
    if (mainEdge) {
      commitSandbox(mainEdge.uci);
    }
  };

  const sandboxJumpStart = () => {
    if (!sandbox || sandbox.moves.length === 0) return;
    setSandbox({
      ...sandbox,
      fen: sandbox.startFen,
      moves: [],
      redoMoves: [...sandbox.moves, ...sandbox.redoMoves],
    });
    setSandboxBounce((b) => b + 1);
  };

  const sandboxJumpEnd = () => {
    if (!sandbox || sandbox.redoMoves.length === 0) return;
    const allMoves = [...sandbox.moves, ...sandbox.redoMoves];
    const replayed = replaySandbox(sandbox.startFen, allMoves);
    setSandbox({ ...sandbox, ...replayed, redoMoves: [] });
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
    setSession((s) => advance(s, toBoard, canDrill));
  };

  // The comparison names the book move, so it has to wait until the position is solved or given away.
  const whyDisabled =
    inSandbox || session.lastWrongUci === null || (session.phase !== 'forced' && session.phase !== 'resolved');

  const onWhy = async () => {
    if (!node || !session.lastWrongUci || whyDisabled) return;
    const book = primaryEdge(node).uci;
    const user = session.lastWrongUci;
    const key = `${node.fen}|${user}|${book}`;
    const request = ++diffRequest.current;
    setDiffOpen(true);
    diffAbort.current?.abort();
    const cached = diffCache.current.get(key);
    if (cached) return setDiffState({ loading: false, error: null, result: cached });
    setDiffState({ loading: true, error: null, result: null });
    const controller = new AbortController();
    diffAbort.current = controller;
    try {
      const result = await diffFn(node.fen, user, book, { plies: 4, signal: controller.signal });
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
    if (sandbox) {
      setSandbox(null);
      return;
    }
    const from = session.phase === 'complete' ? drillBoardFen(repertoire, repertoire.rootFen) : session.boardFen;
    setSandbox(sandboxAt(from, 'drill'));
  };

  /** Start a fresh session over everything due now (e.g. after adding lines to a finished or empty session). */
  const restartWithDue = () => {
    const list = dueNodes(repertoire, now()).map((n) => n.fen);
    if (list.length === 0) return;
    completedRef.current = false;
    setSandbox(null);
    const [first, ...rest] = list;
    setSession((s) =>
      startNode(
        { ...s, total: list.length, cards: {}, weak: [], stats: EMPTY_STATS, outcome: null },
        first!,
        rest,
        toBoard,
      ),
    );
  };

  /** Dry run of "Add line to repertoire" for the current sandbox line. */
  const addLinePreview = useMemo(
    () =>
      onRepertoireEdit && sandbox && sandbox.moves.length > 0
        ? addLineToRepertoire(repertoire, sandbox.startFen, sandbox.moves)
        : null,
    [onRepertoireEdit, sandbox, repertoire],
  );

  const handleAddLine = () => {
    if (!sandbox || !onRepertoireEdit) return;
    const res = addLineToRepertoire(repertoire, sandbox.startFen, sandbox.moves, now());
    if (res.addedMoves === 0) return;
    onRepertoireEdit(res.repertoire);
    setAddLineNote({
      fen: sandbox.fen,
      text: `Added ${res.addedMoves} move${res.addedMoves === 1 ? '' : 's'} to ${repertoire.name}. Keep playing to extend the line.`,
    });
    // Continue from the end of the added line, which is now a repertoire position.
    setSandbox(sandboxAt(sandbox.fen, sandbox.origin));
  };

  /* ------------------------------ derived view ------------------------------ */

  const outcome = session.outcome;
  const sessionComplete = session.phase === 'complete';
  /** The drilled position is still to be solved: nothing on screen may give the move away. */
  const isRecalling = !inSandbox && (session.phase === 'awaiting' || session.phase === 'hint');
  const drillFen = diffOpen && node ? drillBoardFen(repertoire, node.fen) : session.boardFen;
  // The comparison shows the board after the mistake: that is where the red refutation arrow is a legal move.
  const mistakeFen = diffOpen && session.lastWrongUci ? applyUci(drillFen, session.lastWrongUci) : null;
  const displayFen = inSandbox ? sandbox.fen : (mistakeFen ?? drillFen);
  /** What the tree follows: always a position of the repertoire while drilling. */
  const trackedFen = useMemo(
    () => normalizeFen(inSandbox ? displayFen : drillFen),
    [inSandbox, displayFen, drillFen],
  );
  const leadInShown = !inSandbox && !diffOpen && session.leadInFen !== null;
  const boardFenShown = leadInShown ? session.leadInFen! : displayFen;
  const normalizedDisplayFen = useMemo(() => normalizeFen(displayFen), [displayFen]);
  const showEnginePanel = inSandbox || (engineLinesEnabled && !isRecalling);
  const boardActive = inSandbox || !sessionComplete;

  // Notify parent (VariationTree) when board FEN changes so tree follows active moves.
  useEffect(() => {
    if (!boardActive) return;
    onBoardFenChange?.(trackedFen);
  }, [trackedFen, boardActive, onBoardFenChange]);

  // Run live Stockfish Multi-PV (3 lines) whenever Sandbox Mode or Engine Lines is active.
  // Cancels any in-flight search cleanly on rapid arrow-key navigation with zero flicker.
  useEffect(() => {
    if (!showEnginePanel || !boardActive) return;
    const cached = multiPvCache.current.get(normalizedDisplayFen);
    let cancelled = false;
    if (cached) {
      Promise.resolve(cached).then((lines) => {
        if (!cancelled) {
          multiPvInFlightRef.current = false;
          setMultiPvResult({ fen: normalizedDisplayFen, error: null, lines, cancelledPrevious: false });
        }
      });
      return () => {
        cancelled = true;
      };
    }

    const wasInFlight = multiPvInFlightRef.current;
    multiPvInFlightRef.current = true;
    const controller = new AbortController();
    // Micro-debounce only when interrupting an active search (rapid stepping) to prevent engine churn
    const delayMs = wasInFlight ? 80 : 0;
    const timer = setTimeout(() => {
      if (cancelled) return;
      void analyzeMultiPvFn(displayFen, 12, 3, { signal: controller.signal })
        .then((lines) => {
          if (cancelled) return;
          multiPvInFlightRef.current = false;
          // No lines: the search was replaced by someone else's. Ask again next time.
          if (lines.length > 0) multiPvCache.current.set(normalizedDisplayFen, lines);
          setMultiPvResult({
            fen: normalizedDisplayFen,
            error: null,
            lines,
            cancelledPrevious: false,
          });
        })
        .catch((err) => {
          if (cancelled || (err as Error)?.name === 'AbortError') return;
          multiPvInFlightRef.current = false;
          const msg = err instanceof Error ? err.message : String(err);
          setMultiPvResult({
            fen: normalizedDisplayFen,
            error: `Analysis unavailable: ${msg}`,
            lines: [],
            cancelledPrevious: false,
          });
        });
    }, delayMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [showEnginePanel, boardActive, displayFen, normalizedDisplayFen, analyzeMultiPvFn]);

  const activeMultiPvLines = useMemo(() => {
    if (!showEnginePanel || multiPvResult.fen !== normalizedDisplayFen) return [];
    return multiPvResult.lines;
  }, [showEnginePanel, multiPvResult, normalizedDisplayFen]);

  const multiPvLoading =
    showEnginePanel &&
    boardActive &&
    multiPvResult.fen !== normalizedDisplayFen;

  const handlePlayPvSequence = (pvUci: string[], upToIndex: number) => {
    const base = sandbox ?? sandboxAt(displayFen, 'drill');
    const replayed = replaySandbox(base.startFen, [...base.moves, ...pvUci.slice(0, upToIndex + 1)]);
    setPromo(null);
    setDiffOpen(false);
    setSandbox({ ...base, ...replayed, redoMoves: [] });
    setSandboxBounce((b) => b + 1);
  };

  const handleResetToDrillPosition = () => {
    setPromo(null);
    setDiffOpen(false);
    if (inSandbox) {
      setSandbox(
        sessionComplete
          ? sandboxAt(drillBoardFen(repertoire, repertoire.rootFen), 'drill')
          : sandboxAt(session.boardFen, 'drill'),
      );
      setSandboxBounce((b) => b + 1);
    }
  };

  const dests = useMemo(() => {
    if (sandboxFen) return legalDests(sandboxFen);
    if (!node || diffOpen || session.leadInFen) return undefined;
    if (session.phase === 'forced') return destsForUci(session.outcome?.bookMoveUci ?? primaryEdge(node).uci);
    if (session.phase === 'awaiting' || session.phase === 'hint') return legalDests(session.boardFen);
    return undefined;
  }, [sandboxFen, node, diffOpen, session.leadInFen, session.phase, session.outcome, session.boardFen]);

  /* ---------------------------- keyboard shortcuts --------------------------- */

  const arenaRootRef = useRef<HTMLDivElement | null>(null);
  const shortcutRef = useRef<(e: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    shortcutRef.current = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
      // Ignore DrillArena shortcuts when a modal dialog is open above the workspace.
      if (typeof document !== 'undefined' && document.querySelector('[aria-modal="true"]')) return;
      // Ignore shortcuts while DrillArena is hidden on a non-drill mobile tab.
      for (let el: HTMLElement | null = arenaRootRef.current; el; el = el.parentElement) {
        if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
          if (window.getComputedStyle(el).display === 'none') return;
        }
        if (el.classList.contains('hidden')) {
          const lgVisible = el.classList.contains('lg:block') || el.classList.contains('lg:flex');
          const isLg =
            typeof window !== 'undefined' &&
            (typeof window.matchMedia === 'function'
              ? window.matchMedia('(min-width: 1024px)').matches
              : (window.innerWidth || 1024) >= 1024);
          if (!lgVisible || !isLg) return;
        }
      }
      const key = e.key.toLowerCase();
      // While the promotion picker is open, only Escape cancels it; block all other drill shortcuts.
      if (promo) {
        if (key === 'escape') {
          e.preventDefault();
          choosePromotion(null);
        }
        return;
      }
      const onButton = (e.target as HTMLElement | null)?.tagName?.toLowerCase() === 'button';
      if ((key === ' ' || key === 'enter') && !onButton && !inSandbox && session.phase === 'resolved') {
        e.preventDefault();
        onNext();
      } else if (key === ' ' && !onButton) {
        e.preventDefault();
        setOrientation((o) => (o === 'w' ? 'b' : 'w'));
      } else if (key === 'arrowright' && !inSandbox && session.phase === 'resolved') {
        e.preventDefault();
        onNext();
      } else if (key === 'r') {
        e.preventDefault();
        if (inSandbox) {
          handleResetToDrillPosition();
        } else if (session.currentFen) {
          // Only puts the pieces back. Starting the position over would turn a missed first try into a
          // fresh "cold" attempt, or skip replaying the solution.
          setPromo(null);
          bounceBack();
        }
      } else if (key === 'h' && !inSandbox && session.phase === 'awaiting') {
        onHint();
      } else if (key === 'f') {
        setOrientation((o) => (o === 'w' ? 'b' : 'w'));
      } else if (key === 'w' && !whyDisabled) {
        void onWhy();
      } else if (key === 's') {
        onSandbox();
      } else if ((key === 'arrowleft' || key === 'backspace') && inSandbox && sandbox.moves.length > 0) {
        e.preventDefault();
        sandboxUndo();
      } else if (key === 'arrowright' && inSandbox) {
        e.preventDefault();
        sandboxRedoOrMainline();
      } else if (key === 'arrowup' && inSandbox) {
        e.preventDefault();
        sandboxJumpStart();
      } else if (key === 'arrowdown' && inSandbox) {
        e.preventDefault();
        sandboxJumpEnd();
      } else if (key === 'escape') {
        if (drillSettingsOpen) {
          e.preventDefault();
          setDrillSettingsOpen(false);
        } else if (diffOpen) {
          e.preventDefault();
          setDiffOpen(false);
        } else if (inSandbox) {
          e.preventDefault();
          setSandbox(null);
        }
      }
    };
  });
  useEffect(() => {
    const listener = (e: KeyboardEvent) => shortcutRef.current(e);
    globalThis.addEventListener?.('keydown', listener);
    return () => globalThis.removeEventListener?.('keydown', listener);
  }, []);

  const diff = diffState.result;
  const showingDiff = diffOpen && !inSandbox;

  // Blitz Zero-Hint Drill Mode: strip legal move dots & hover guides during active recall by default
  const isZeroHintActive = isRecalling && !showingDiff && !showLegalMoveHints;

  const recallKey = isZeroHintActive ? `${repertoire.id}:${session.currentFen}:${session.serial}` : null;
  // Before the browser paints: not even one frame may show the new position with its answer next to it.
  useLayoutEffect(() => {
    onRecallChange?.(recallKey);
  }, [recallKey, onRecallChange]);

  // Resolve active annotation edge ONLY in Sandbox/Explorer OR Drill Reveal (forced) / Review (resolved) — NEVER before answering
  const sandboxAnnotationEdge = useMemo(() => {
    if (!inSandbox || !sandbox) return undefined;
    let prevFenNorm: NormalizedFen | undefined;
    let lastUci: string | undefined;
    if (sandbox.moves.length > 0) {
      lastUci = sandbox.moves[sandbox.moves.length - 1];
      const prevReplayed = replaySandbox(sandbox.startFen, sandbox.moves.slice(0, -1));
      prevFenNorm = normalizeFen(prevReplayed.fen);
    }
    return findSandboxAnnotationEdge(repertoire, normalizedDisplayFen, prevFenNorm, lastUci);
  }, [inSandbox, sandbox, repertoire, normalizedDisplayFen]);

  const drillAnnotationEdge = useMemo(() => {
    if (inSandbox || !node) return undefined;
    if (session.phase === 'resolved') return findBookEdge(node, session.resolvedUci);
    if (session.phase === 'forced') return primaryEdge(node);
    return undefined;
  }, [inSandbox, node, session.phase, session.resolvedUci]);

  const activeAnnotationEdge = inSandbox ? sandboxAnnotationEdge : drillAnnotationEdge;

  const shapes = useMemo(() => {
    const pvArrows = showEnginePanel ? activeMultiPvLines.map((l) => l.pvUci[0]) : undefined;
    if (inSandbox) {
      return buildAutoShapes({
        annotation: sandboxAnnotationEdge?.annotations,
        enginePvMovesUci: pvArrows,
      });
    }
    if (!node) return [];
    return buildAutoShapes({
      annotation: drillAnnotationEdge?.annotations,
      bookMoveUci:
        showingDiff || session.phase === 'forced' ? (outcome?.reveal?.bookMoveUci ?? primaryEdge(node).uci) : null,
      refutationMoveUci: showingDiff ? diff?.refutationMoveUci : null,
      enginePvMovesUci: pvArrows,
    });
  }, [
    showEnginePanel,
    activeMultiPvLines,
    inSandbox,
    sandboxAnnotationEdge,
    drillAnnotationEdge,
    node,
    session.phase,
    showingDiff,
    outcome,
    diff,
  ]);

  const highlights = useMemo<SquareHighlight[]>(() => {
    if (inSandbox) return [];
    const hint = session.phase === 'hint' && !showingDiff ? hintHighlight(outcome?.hintOriginSquare) : [];
    const diffHighlights =
      showingDiff && showSquareDiffOverlay ? diffToHighlights(diff?.squareDiffs) : [];
    return [...hint, ...diffHighlights];
  }, [inSandbox, session.phase, showingDiff, showSquareDiffOverlay, outcome, diff]);

  const status = describe(session, inSandbox);
  const bookComment = inSandbox
    ? sandboxAnnotationEdge?.comment
    : session.phase === 'forced'
      ? (outcome?.reveal?.comment ?? drillAnnotationEdge?.comment)
      : session.phase === 'resolved'
        ? drillAnnotationEdge?.comment
        : undefined;
  const activeNagBadges = useMemo(
    () => formatNagBadges(activeAnnotationEdge?.nags),
    [activeAnnotationEdge],
  );

  // Crisp weak-queue header summary (remaining cold passes for current or front weak entry)
  const weakQueueHeaderLabel = useMemo(() => {
    if (session.weak.length === 0) return null;
    const focusEntry =
      (session.currentFen ? session.weak.find((e) => e.nodeFen === session.currentFen) : undefined) ??
      session.weak[0]!;
    const card = session.cards[focusEntry.nodeFen] ?? repertoire.nodes[focusEntry.nodeFen]?.card;
    const remainingPasses = Math.max(
      1,
      focusEntry.requiredColdHits - (card?.consecutiveColdHits ?? 0),
    );
    const passText =
      remainingPasses === 1
        ? '1 cold pass left'
        : `${remainingPasses} consecutive passes left`;
    return `Weak Queue: ${session.weak.length} (${passText})`;
  }, [session.weak, session.currentFen, session.cards, repertoire.nodes]);

  /* --------------------------------- render --------------------------------- */

  if (sessionComplete && !inSandbox) {
    const hasMoves = Object.values(repertoire.nodes).some((n) => n.edges.length > 0);
    const dueNow = dueNodes(repertoire, now()).length;
    return (
      <div className="flex min-h-[60vh] items-center justify-center bg-neutral-950 p-6 text-neutral-100 lg:min-h-[70vh]">
        <section data-testid="session-complete" className="w-full max-w-md space-y-4 rounded-2xl bg-neutral-900 p-6 ring-1 ring-white/10">
          <h1 className="text-2xl font-bold">
            {!hasMoves
              ? 'This repertoire is empty'
              : session.stats.reviewed > 0
                ? 'Session complete'
                : dueNow > 0
                  ? 'Ready to drill'
                  : 'Nothing to drill right now'}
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
            {!hasMoves
              ? 'Open Sandbox Mode, play the moves of your line on the board, then press "Add line to repertoire".'
              : dueNow > 0
                ? `${dueNow} position${dueNow === 1 ? ' is' : 's are'} ready to drill.`
                : session.stats.reviewed === 0
                  ? 'No trainable positions are due in this repertoire. Click any move in the tree to look at it on the board.'
                  : 'Every weak position was cleared with cold first-try passes.'}
          </p>
          <div className="flex flex-wrap gap-2">
            {dueNow > 0 && (
              <button
                type="button"
                data-testid="start-due-drill-btn"
                onClick={restartWithDue}
                className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-sky-500"
              >
                Start drilling ({dueNow} due)
              </button>
            )}
            <button
              type="button"
              data-testid="open-sandbox-btn"
              onClick={onSandbox}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500/20 px-3 py-1.5 text-sm font-medium text-amber-100 ring-1 ring-amber-400/50 hover:bg-amber-500/30"
            >
              <FlaskConical className="h-4 w-4" aria-hidden="true" />
              {hasMoves ? 'Explore in Sandbox' : 'Open Sandbox'}
            </button>
          </div>
        </section>
      </div>
    );
  }

  const done = session.stats.reviewed;
  const position = Math.min(done + (session.phase === 'resolved' ? 0 : 1), Math.max(session.total, 1));

  return (
    <div ref={arenaRootRef} className="bg-neutral-950 pb-28 text-neutral-100 lg:pb-2">
      <div className="mx-auto flex max-w-6xl flex-col gap-3 p-3 lg:flex-row lg:items-start lg:gap-5 lg:px-2 lg:py-2">
        {/* Board pane */}
        <section
          className="w-full lg:w-[min(64vh,430px)] lg:flex-none xl:w-[min(70vh,520px)]"
          aria-label="Board"
        >
          <ChessgroundBoard
            fen={boardFenShown}
            orientation={orientation}
            dests={dests}
            lastMove={
              showingDiff && mistakeFen && session.lastWrongUci
                ? [session.lastWrongUci.slice(0, 2), session.lastWrongUci.slice(2, 4)]
                : showingDiff || inSandbox || leadInShown
                  ? undefined
                  : session.lastMove
            }
            shapes={shapes}
            highlights={highlights}
            showDests={!isZeroHintActive}
            zeroHint={isZeroHintActive}
            flashWrongToken={inSandbox ? 0 : session.wrongFlashToken}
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
          <header className="relative flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h1 className="truncate text-lg font-semibold">{repertoire.name}</h1>
              {weakQueueHeaderLabel && (
                <span
                  data-testid="weak-queue-pill"
                  className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2.5 py-0.5 text-[11px] font-semibold text-amber-200 ring-1 ring-amber-400/45"
                >
                  <AlertCircle className="h-3 w-3 shrink-0 text-amber-300" aria-hidden="true" />
                  <span>{weakQueueHeaderLabel}</span>
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid="toggle-engine-lines-btn"
                aria-pressed={inSandbox || engineLinesEnabled}
                title={engineLinesEnabled && isRecalling ? 'Engine lines appear once you have answered' : undefined}
                onClick={() => setEngineLinesEnabled((v) => !v)}
                className={clsx(
                  'inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium ring-1 transition',
                  inSandbox || engineLinesEnabled
                    ? 'bg-sky-600/25 text-sky-200 ring-sky-400/50'
                    : 'bg-white/5 text-neutral-300 ring-white/10 hover:bg-white/10',
                )}
              >
                <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Engine Lines (MultiPV 3)</span>
              </button>
              <button
                type="button"
                data-testid="drill-settings-btn"
                aria-expanded={drillSettingsOpen}
                aria-label="Drill Settings"
                title="Drill Settings (Legal Move Hints)"
                onClick={() => setDrillSettingsOpen((v) => !v)}
                className={clsx(
                  'inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium ring-1 transition',
                  drillSettingsOpen
                    ? 'bg-violet-600/25 text-violet-100 ring-violet-400/50'
                    : showLegalMoveHints
                      ? 'bg-amber-500/15 text-amber-200 ring-amber-400/35 hover:bg-amber-500/25'
                      : 'bg-white/5 text-neutral-300 ring-white/10 hover:bg-white/10',
                )}
              >
                {showLegalMoveHints ? (
                  <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <EyeOff className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                )}
                <SlidersHorizontal className="h-3 w-3 hidden sm:inline" aria-hidden="true" />
              </button>
              <button
                type="button"
                data-testid="sound-toggle-btn"
                aria-pressed={!muted}
                aria-label={muted ? 'Turn sounds on' : 'Mute sounds'}
                title={muted ? 'Sounds off' : 'Sounds on'}
                onClick={() => {
                  writeSoundMuted(!muted);
                  setMuted(!muted);
                }}
                className="rounded-lg bg-white/5 p-1.5 text-neutral-300 ring-1 ring-white/10 hover:bg-white/10"
              >
                {muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
              </button>
              {!sessionComplete && (
                <span className="font-mono text-xs font-semibold tabular-nums text-neutral-300" data-testid="progress">
                  {position} / {session.total}
                </span>
              )}
            </div>

            {/* Compact Drill Settings Popover */}
            {drillSettingsOpen && (
              <div
                data-testid="drill-settings-popover"
                role="region"
                aria-label="Drill Settings"
                className="mt-1 w-full rounded-xl bg-neutral-900 p-3 text-xs shadow-xl ring-1 ring-white/15"
              >
                <div className="flex items-start justify-between gap-3">
                  <label className="flex flex-1 cursor-pointer items-start justify-between gap-3">
                    <div>
                      <div className="font-semibold text-neutral-100">Show Legal Move Hints</div>
                      <p className="mt-0.5 text-[11px] text-neutral-400">
                        Default OFF (Zero-Hint Blitz Mode). Strips legal-move dots and hover guides
                        during active recall drills.
                      </p>
                    </div>
                    <input
                      type="checkbox"
                      role="switch"
                      data-testid="toggle-legal-move-hints"
                      aria-label="Show Legal Move Hints"
                      checked={showLegalMoveHints}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setShowLegalMoveHints(next);
                        writeShowLegalMoveHints(next);
                      }}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-violet-500"
                    />
                  </label>
                </div>
              </div>
            )}
          </header>

          <div
            role="status"
            aria-live="polite"
            data-testid="status-panel"
            className={clsx(
              'min-h-[96px] rounded-xl p-3.5 ring-1 transition-colors',
              status.tone === 'good' && 'bg-emerald-950/50 ring-emerald-400/35',
              status.tone === 'warn' && 'bg-amber-950/50 ring-amber-400/40',
              status.tone === 'bad' && 'bg-red-950/50 ring-red-400/40',
              status.tone === 'info' && 'bg-white/5 ring-white/10',
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-semibold" data-testid="status-title">{status.title}</p>
                {!inSandbox && session.phase === 'hint' && (
                  <span
                    data-testid="second-chance-badge"
                    className="rounded-full bg-amber-500/25 px-2.5 py-0.5 text-[11px] font-semibold text-amber-200 ring-1 ring-amber-400/50"
                  >
                    Second Chance — Move this piece
                  </span>
                )}
                {!inSandbox && session.phase === 'forced' && (
                  <span
                    data-testid="forced-replay-badge"
                    className="rounded-full bg-red-500/25 px-2.5 py-0.5 text-[11px] font-semibold text-red-200 ring-1 ring-red-400/50"
                  >
                    Play the correct move on the board to continue
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {isZeroHintActive && (
                  <span
                    data-testid="zero-hint-indicator"
                    className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-300 ring-1 ring-emerald-400/30"
                  >
                    <EyeOff className="h-2.5 w-2.5" aria-hidden="true" />
                    Zero-Hint
                  </span>
                )}
                {!inSandbox && session.phase === 'resolved' && session.lastElapsedMs !== null && (
                  <span
                    data-testid="response-time-badge"
                    className={clsx(
                      'inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums ring-1',
                      session.lastElapsedMs < 2500
                        ? 'bg-emerald-500/20 text-emerald-200 ring-emerald-400/40'
                        : 'bg-white/10 text-neutral-300 ring-white/15',
                    )}
                  >
                    {session.lastElapsedMs < 2500 ? (
                      <Zap className="h-3 w-3 text-emerald-300" aria-hidden="true" />
                    ) : (
                      <Timer className="h-3 w-3 text-neutral-400" aria-hidden="true" />
                    )}
                    <span>{(session.lastElapsedMs / 1000).toFixed(1)}s</span>
                    {session.lastElapsedMs < 2500 && (
                      <span className="text-[10px] text-emerald-300">
                        {outcome?.fsrsRatingApplied === 4 ? '· Easy' : '· <2.5s'}
                      </span>
                    )}
                  </span>
                )}
                {inSandbox && (
                  <span className="rounded-full bg-amber-500/90 px-2.5 py-0.5 text-[11px] font-semibold text-black">
                    Sandbox — moves are not graded
                  </span>
                )}
              </div>
            </div>
            {status.detail && (
              <p className="mt-1 text-sm text-neutral-300">
                {inSandbox && sandbox.origin === 'tree'
                  ? 'Showing the position you picked in the tree. Play moves to explore; press Sandbox Mode again to return to the drill.'
                  : status.detail}
              </p>
            )}
            {(bookComment || activeNagBadges.length > 0) && (
              <div
                data-testid="book-comment"
                className="mt-2 max-h-36 space-y-1.5 overflow-y-auto rounded-lg bg-black/35 p-2.5 text-sm text-neutral-100 ring-1 ring-white/10"
              >
                {activeNagBadges.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5" data-testid="nag-badges">
                    {activeAnnotationEdge && (
                      <span className="font-mono text-xs font-bold text-white">
                        {activeAnnotationEdge.san}
                      </span>
                    )}
                    {activeNagBadges.map((badge) => (
                      <span
                        key={badge.symbol}
                        title={badge.label}
                        className={clsx(
                          'inline-flex items-center rounded px-1.5 py-0.5 font-mono text-[11px] font-bold ring-1',
                          badge.tone === 'good' &&
                            'bg-emerald-500/20 text-emerald-200 ring-emerald-400/40',
                          badge.tone === 'warn' &&
                            'bg-amber-500/20 text-amber-200 ring-amber-400/40',
                          badge.tone === 'bad' && 'bg-red-500/20 text-red-200 ring-red-400/40',
                          badge.tone === 'info' && 'bg-sky-500/20 text-sky-200 ring-sky-400/40',
                        )}
                      >
                        {badge.symbol}
                      </span>
                    ))}
                  </div>
                )}
                {bookComment && (
                  <p className="text-xs leading-relaxed text-neutral-200 italic">{bookComment}</p>
                )}
              </div>
            )}
            {inSandbox && (
              <div className="mt-3 space-y-2" data-testid="sandbox-line">
                <div className="flex flex-wrap items-center gap-1 font-mono text-xs text-neutral-200">
                  {sandbox.moves.length === 0 ? (
                    <span className="font-sans text-neutral-400">
                      {onRepertoireEdit
                        ? 'Play moves on the board. You can add the line to your repertoire.'
                        : 'Play moves on the board.'}
                    </span>
                  ) : (
                    pvToSan(sandbox.startFen, sandbox.moves).map((tok, i) => (
                      <span key={`${i}-${tok}`} className={/\.$/.test(tok) ? 'text-neutral-500' : ''}>
                        {tok}
                      </span>
                    ))
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="sandbox-undo-btn"
                    disabled={sandbox.moves.length === 0}
                    onClick={sandboxUndo}
                    className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-1 text-xs font-medium hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                    Undo move
                  </button>
                  {addLinePreview && (
                    <button
                      type="button"
                      data-testid="add-line-btn"
                      disabled={addLinePreview.addedMoves === 0}
                      onClick={handleAddLine}
                      title={addLinePreview.error}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-white/10 disabled:text-neutral-300"
                    >
                      <ListPlus className="h-3.5 w-3.5" aria-hidden="true" />
                      {addLinePreview.error
                        ? 'Start position not in repertoire'
                        : addLinePreview.addedMoves === 0
                          ? 'Line already in repertoire'
                          : `Add line to repertoire (+${addLinePreview.addedMoves})`}
                    </button>
                  )}
                </div>
                {addLineNote && addLineNote.fen === sandbox.fen && sandbox.moves.length === 0 && (
                  <p className="text-xs text-emerald-300" data-testid="add-line-note">
                    {addLineNote.text}
                  </p>
                )}
              </div>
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
            whyDisabled={whyDisabled}
            nextDisabled={inSandbox || session.phase !== 'resolved'}
            nextPrimary={!inSandbox && session.phase === 'resolved'}
            sandboxActive={inSandbox}
          />

          <p className="hidden text-[11px] text-neutral-500 lg:block" data-testid="shortcut-help">
            Keys: <kbd className="font-mono">Space</kbd> next/flip · <kbd className="font-mono">←/→/↑/↓</kbd>{' '}
            step · <kbd className="font-mono">R</kbd> reset · <kbd className="font-mono">H</kbd> hint ·{' '}
            <kbd className="font-mono">W</kbd> why · <kbd className="font-mono">S</kbd> sandbox ·{' '}
            <kbd className="font-mono">F</kbd> flip · <kbd className="font-mono">Esc</kbd> close
          </p>

          {showEnginePanel && (
            <StockfishAnalysisPanel
              fen={displayFen}
              loading={multiPvLoading}
              error={multiPvResult.fen === normalizedDisplayFen ? multiPvResult.error : null}
              lines={activeMultiPvLines}
              inSandbox={inSandbox}
              canResetToDrill={
                inSandbox &&
                normalizeFen(sandbox.fen) !==
                  normalizeFen(sessionComplete ? drillBoardFen(repertoire, repertoire.rootFen) : session.boardFen)
              }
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
        showSquareOverlay={showSquareDiffOverlay}
        onToggleSquareOverlay={setShowSquareDiffOverlay}
        onPreviewLine={(uciMoves) => {
          const baseFen = drillBoardFen(repertoire, node?.fen ?? repertoire.rootFen);
          const replayed = replaySandbox(baseFen, uciMoves);
          setDiffOpen(false);
          setSandbox({ startFen: baseFen, ...replayed, redoMoves: [], origin: 'drill' });
          setSandboxBounce((b) => b + 1);
        }}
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
          {topLine?.depth !== undefined && (
            <span data-testid="engine-depth" className="font-mono text-[11px] text-neutral-400">
              depth {topLine.depth}
            </span>
          )}
          {loading && (
            <span
              data-testid="multipv-updating-pill"
              className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-300 ring-1 ring-sky-400/30"
            >
              Updating…
            </span>
          )}
        </div>

        <button
          type="button"
          data-testid="reset-to-drill-btn"
          disabled={!inSandbox && !canResetToDrill}
          onClick={onResetToDrill}
          className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-1 text-[11px] font-medium text-neutral-100 hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RotateCcw className="h-3 w-3" aria-hidden="true" />
          Return to Position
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

      <div className="min-h-[116px] space-y-1.5">
        {loading && lines.length === 0 && (
          <p className="py-4 text-center text-[11px] text-neutral-400" data-testid="multipv-loading">
            Evaluating position (MultiPV 3)…
          </p>
        )}

        {error && (
          <p role="alert" className="text-[11px] text-amber-300">
            {error}
          </p>
        )}

        {lines.length > 0 &&
          lines.map((line) => {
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
      if (s.leadInFen) return { title: 'Opponent to move…', detail: 'Watch their move, then answer it.', tone: 'info' };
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
        return {
          title: o.fsrsRatingApplied === 4 ? 'Correct — Easy!' : 'Correct!',
          detail:
            o.fsrsRatingApplied === undefined
              ? 'Cold re-drill passed. The schedule stays as graded when you missed it.'
              : 'Cold first-try pass.',
          tone: 'good',
        };
      }
      return { title: 'Done', detail: 'Press Next to continue.', tone: 'info' };
    default:
      return { title: '', tone: 'info' };
  }
}

export default DrillArena;
