import { useEffect, useMemo, useRef, useState } from 'react';
import { clsx } from 'clsx';
import { createEmptyCard } from 'ts-fsrs';
import { Bot, Check, Flame, GitBranch, KeyRound, Loader2, Lock, MapPin, Minus, Play, Plus, SearchCheck, Sparkles, UserCheck, X } from 'lucide-react';
import { synthesizeFallbackExplorerResponse } from '../../core/explorerFallback';
import {
  autoBuildRepertoireBranch,
  buildExplorerRequestUrl,
  computeEffectiveMinGames,
  DEFAULT_MIN_CANDIDATE_GAMES,
  defaultExplorerQueue,
  detectOpeningStem,
  findSanPathToFen,
  formatStemLine,
  LichessExplorerQueue,
  MIN_CANDIDATE_GAMES_PRESETS,
  rankUserNodeCandidates,
  scanRepertoireGaps,
  trunkPositions,
} from '../../core/lichessAutoBuilder';
import {
  getLichessToken,
  isLichessAuthError,
  LICHESS_TOKEN_CHANGE_EVENT,
} from '../../core/lichessToken';
import type {
  AutoBuildBranchOptions,
  LichessExplorerResponse,
} from '../../core/lichessAutoBuilder';
import type { SharpnessAndCliffResult } from '../../core/personalBookEngine';
import { normalizeFen, STANDARD_START_FEN } from '../../core/pgnCompiler';
import { fromFsrsCard } from '../../core/types';
import type {
  Color,
  NormalizedFen,
  OpeningStemPly,
  PersonalBook,
  Repertoire,
  RepertoireEdge,
  RepertoireGap,
  SearchAnchorMode,
  VenomConfig,
} from '../../core/types';
import { formatCp } from '../board/chessUtils';
import { LichessTokenConfig } from '../shared/LichessTokenConfig';
import {
  cloneRepertoire,
  createAntiDryEvalDropGate,
  createEmptyRepertoire,
  DEFAULT_VENOM_CONFIG,
  detectPersonalHabitAtNode,
  ensureNodeOnRepertoire,
  evaluateCandidatesSharpness,
  filterAntiDryCandidates,
  finalizeRepertoireCards,
  findHabitReplacementsInRepertoire,
  getPersonalOpponentMoveCounts,
  LICHESS_RATING_BRACKETS,
  LICHESS_SPEEDS,
  mergeRepertoires,
  OPENING_PRESETS,
  selectPersonalBiasedOpponentReplies,
  STYLE_PRESET_META,
  upsertEdgeOnNode,
} from './builderUtils';
import type {
  HabitReplacementEntry,
  LichessSpeed,
  PersonalHabitSummary,
  StylePreset,
} from './builderUtils';

/* -------------------------------------------------------------------------- */
/* Props & Internal Types                                                     */
/* -------------------------------------------------------------------------- */

export interface AutoBuilderModalProps {
  open: boolean;
  onClose: () => void;
  /** Called when the user saves/commits the built or merged repertoire. */
  onComplete: (repertoire: Repertoire) => void;
  /** Optional existing repertoire to extend/merge into. */
  existingRepertoire?: Repertoire;
  /** Optional starting FEN override when opening the modal. */
  initialFen?: string;
  /** Currently selected board FEN from DrillArena / VariationTree (for Mode B: Current Board Position). */
  currentBoardFen?: string;
  /** Pre-formatted SAN path to `currentBoardFen`. */
  currentBoardSanPath?: string[];
  /** Optional initial Search Anchor Mode (defaults to `'tabiya'`). */
  initialAnchorMode?: SearchAnchorMode;
  /** Optional indexed PersonalBook (OpeningTree book) for personal opponent bias & habit replacement alerts. */
  personalBook?: PersonalBook | null;
  /** Optional dual personal books keyed by color (`white` / `black`). */
  personalBooks?: { white?: PersonalBook | null; black?: PersonalBook | null };
  /** Initial state for the "Bias by My Personal Games (OpeningTree Book)" toggle. */
  initialBiasByPersonalBook?: boolean;
  /** Initial state for the "Anti-Dry / Force Sharpness" toggle. */
  initialAntiDryForceSharpness?: boolean;
  /** Initial threshold (in cp) for the "Min Opponent Cliff (cp)" slider. Defaults to `30`. */
  initialMinOpponentCliffCp?: number;
  /** Injectable Lichess Explorer queue (defaults to `defaultExplorerQueue`). */
  queue?: LichessExplorerQueue;
  /** Optional Stockfish centipawn-drop evaluator callback. */
  evaluateMoveDropCp?: AutoBuildBranchOptions['evaluateMoveDropCp'];
  /** Injectable branch builder (defaults to `autoBuildRepertoireBranch`). */
  buildBranchFn?: typeof autoBuildRepertoireBranch;
  /** Clock used for FSRS card creation and `updatedAt`. */
  now?: () => Date;
}

interface CyborgQueueItem {
  fen: NormalizedFen;
  ply: number;
  lineSan: string[];
  facedOpponentMoveGames?: number;
  isGapTarget?: boolean;
}

interface CyborgDecision {
  fen: NormalizedFen;
  ply: number;
  lineSan: string[];
  candidates: RepertoireEdge[];
  pickRates: Record<string, number>;
  sharpnessByUci: Record<string, SharpnessAndCliffResult>;
  filteredDryCount: number;
  personalHabit: PersonalHabitSummary | null;
  facedOpponentMoveGames?: number;
}

type BuilderPhase = 'idle' | 'crawling' | 'cyborg-decision' | 'ready';

function formatPlySan(turn: Color, ply: number, san: string, rootBlackToMove: boolean): string {
  const moveNo = Math.floor((ply + (rootBlackToMove ? 1 : 0)) / 2) + 1;
  return turn === 'w' ? `${moveNo}. ${san}` : `${moveNo}... ${san}`;
}

async function resolveCandidatePickRates(
  fen: NormalizedFen,
  candidates: RepertoireEdge[],
  config: VenomConfig,
  explorerQueue: LichessExplorerQueue,
): Promise<Record<string, number>> {
  let totalGames = 0;
  try {
    const { cacheKey } = buildExplorerRequestUrl({
      fen,
      ratings: config.ratings,
      speeds: config.speeds,
      endpoint: config.explorerDb ?? 'lichess',
    });
    const cached: LichessExplorerResponse | undefined = await explorerQueue.getCache().get(cacheKey);
    if (cached) {
      const fromMoves = cached.moves.reduce(
        (sum, m) => sum + (m.white ?? 0) + (m.draws ?? 0) + (m.black ?? 0),
        0,
      );
      totalGames = Math.max(fromMoves, (cached.white ?? 0) + (cached.draws ?? 0) + (cached.black ?? 0));
    }
  } catch {
    // Fallback to candidate sum below.
  }

  if (totalGames <= 0) {
    totalGames = candidates.reduce((sum, c) => sum + (c.gameCount ?? 0), 0);
  }

  const rates: Record<string, number> = {};
  for (const c of candidates) {
    rates[c.uci] = totalGames > 0 && c.gameCount !== undefined ? c.gameCount / totalGames : 0;
  }
  return rates;
}

function countTrainableNodes(rep: Repertoire): number {
  return Object.values(rep.nodes).filter((n) => n.turn === rep.color && n.edges.length > 0).length;
}

function countTotalEdges(rep: Repertoire): number {
  return Object.values(rep.nodes).reduce((sum, n) => sum + n.edges.length, 0);
}

function detectInitialPresetId(fen: string | undefined): string {
  if (!fen) return 'standard';
  try {
    const norm = normalizeFen(fen);
    const match = OPENING_PRESETS.find((p) => p.fen === norm);
    return match ? match.id : 'custom';
  } catch {
    return 'custom';
  }
}

/* -------------------------------------------------------------------------- */
/* Inner Dialog (remounts cleanly each time modal opens)                      */
/* -------------------------------------------------------------------------- */

function AutoBuilderDialog({
  onClose,
  onComplete,
  existingRepertoire,
  initialFen,
  currentBoardFen,
  currentBoardSanPath,
  initialAnchorMode,
  personalBook,
  personalBooks,
  initialBiasByPersonalBook,
  initialAntiDryForceSharpness,
  initialMinOpponentCliffCp = 30,
  queue,
  evaluateMoveDropCp,
  buildBranchFn = autoBuildRepertoireBranch,
  now = () => new Date(),
}: Omit<AutoBuilderModalProps, 'open'>) {
  const explorerQueue = queue ?? defaultExplorerQueue;
  const startingSeedFen = initialFen ?? existingRepertoire?.rootFen ?? STANDARD_START_FEN;

  const detectedStem = useMemo(
    () => detectOpeningStem(existingRepertoire, startingSeedFen, existingRepertoire?.name),
    [existingRepertoire, startingSeedFen],
  );

  const [name, setName] = useState(existingRepertoire?.name ?? 'Venom Repertoire');
  const [color, setColor] = useState<Color>(existingRepertoire?.color ?? 'w');
  const [presetId, setPresetId] = useState<string>(() => detectInitialPresetId(startingSeedFen));
  const [customFen, setCustomFen] = useState<string>(startingSeedFen);
  const [anchorMode, setAnchorMode] = useState<SearchAnchorMode>(initialAnchorMode ?? 'tabiya');
  const [lockedPlyCount, setLockedPlyCount] = useState<number>(() => detectedStem.defaultLockedPlyCount);
  const [discoveredGaps, setDiscoveredGaps] = useState<RepertoireGap[]>([]);
  const [ratings, setRatings] = useState<number[]>(DEFAULT_VENOM_CONFIG.ratings);
  const [speeds, setSpeeds] = useState<LichessSpeed[]>([...DEFAULT_VENOM_CONFIG.speeds]);
  const [explorerDb, setExplorerDb] = useState<'lichess' | 'masters'>('lichess');
  const [style, setStyle] = useState<StylePreset>(DEFAULT_VENOM_CONFIG.style);
  const [minOpponentFreqPct, setMinOpponentFreqPct] = useState<number>(
    Math.round(DEFAULT_VENOM_CONFIG.minOpponentFreq * 100),
  );
  const [minSurprisePct, setMinSurprisePct] = useState<number>(
    Number((DEFAULT_VENOM_CONFIG.minSurpriseFreq * 100).toFixed(1)),
  );
  const [maxSurprisePct, setMaxSurprisePct] = useState<number>(
    Number((DEFAULT_VENOM_CONFIG.maxSurpriseFreq * 100).toFixed(1)),
  );
  const [maxEvalDropCp, setMaxEvalDropCp] = useState<number>(DEFAULT_VENOM_CONFIG.maxEvalDropCp);
  const [maxDepthPlies, setMaxDepthPlies] = useState<number>(DEFAULT_VENOM_CONFIG.maxDepthPlies);
  const [minCandidateGames, setMinCandidateGames] = useState<number>(
    DEFAULT_VENOM_CONFIG.minCandidateGames ?? DEFAULT_MIN_CANDIDATE_GAMES,
  );

  const hasProvidedPersonalBook = Boolean(
    personalBook || personalBooks?.white || personalBooks?.black,
  );
  const [biasByPersonalBook, setBiasByPersonalBook] = useState<boolean>(
    initialBiasByPersonalBook ?? hasProvidedPersonalBook,
  );
  const [antiDryForceSharpness, setAntiDryForceSharpness] = useState<boolean>(
    initialAntiDryForceSharpness ?? false,
  );
  const [minOpponentCliffCp, setMinOpponentCliffCp] = useState<number>(initialMinOpponentCliffCp);
  const [sharpnessWeight, setSharpnessWeight] = useState<number>(1.0);

  const [phase, setPhase] = useState<BuilderPhase>('idle');
  const [progressNodes, setProgressNodes] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);
  const [authFallbackUsed, setAuthFallbackUsed] = useState<boolean>(false);
  const [hasLichessToken, setHasLichessToken] = useState<boolean>(() => Boolean(getLichessToken()));
  const [showTokenPanel, setShowTokenPanel] = useState<boolean>(false);
  const [workingRepertoire, setWorkingRepertoire] = useState<Repertoire | null>(null);
  const [decision, setDecision] = useState<CyborgDecision | null>(null);
  const [pendingQueue, setPendingQueue] = useState<CyborgQueueItem[]>([]);

  const visitedPliesRef = useRef<Map<NormalizedFen, number>>(new Map());
  const abortRef = useRef<AbortController | null>(null);
  const sessionFallbackActiveRef = useRef<boolean>(false);

  useEffect(() => {
    const syncTokenState = () => {
      const configured = Boolean(getLichessToken());
      setHasLichessToken(configured);
      if (configured) {
        sessionFallbackActiveRef.current = false;
        setAuthFallbackUsed(false);
      }
    };
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener(LICHESS_TOKEN_CHANGE_EVENT, syncTokenState);
      return () => {
        globalThis.removeEventListener(LICHESS_TOKEN_CHANGE_EVENT, syncTokenState);
      };
    }
    return undefined;
  }, []);

  // The build is cancelled when the dialog goes away, not whenever the parent re-renders with a new `onClose`
  // (the app does so every second while a Lichess cooldown counts down).
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        abortRef.current?.abort();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
      abortRef.current?.abort();
    };
  }, []);

  const activePersonalBook: PersonalBook | null = useMemo(() => {
    if (personalBooks) {
      const byColor = color === 'w' ? personalBooks.white : personalBooks.black;
      if (byColor) return byColor;
    }
    return personalBook ?? null;
  }, [personalBook, personalBooks, color]);

  const effectivePersonalBook: PersonalBook | undefined = useMemo(
    () => (biasByPersonalBook && activePersonalBook ? activePersonalBook : undefined),
    [biasByPersonalBook, activePersonalBook],
  );

  const effectiveEvaluateMoveDropCp = useMemo(
    () =>
      createAntiDryEvalDropGate({
        antiDryEnabled: antiDryForceSharpness,
        minOpponentCliffCp,
        maxEvalDropCp,
        baseEvaluateMoveDropCp: evaluateMoveDropCp,
      }),
    [antiDryForceSharpness, minOpponentCliffCp, maxEvalDropCp, evaluateMoveDropCp],
  );

  const habitReplacements: HabitReplacementEntry[] = useMemo(() => {
    if (!workingRepertoire || !effectivePersonalBook) return [];
    return findHabitReplacementsInRepertoire(workingRepertoire, effectivePersonalBook);
  }, [workingRepertoire, effectivePersonalBook]);

  const activePreset = useMemo(
    () => OPENING_PRESETS.find((p) => p.id === presetId),
    [presetId],
  );

  const rawStartFen = presetId === 'custom' ? customFen : (activePreset?.fen ?? STANDARD_START_FEN);

  const { normalizedStartFen, fenError } = useMemo(() => {
    try {
      return { normalizedStartFen: normalizeFen(rawStartFen), fenError: null };
    } catch {
      return { normalizedStartFen: null, fenError: 'Invalid starting FEN position.' };
    }
  }, [rawStartFen]);

  const effectiveCurrentBoardFen: NormalizedFen | null = useMemo(() => {
    const candidate = currentBoardFen ?? existingRepertoire?.rootFen;
    if (!candidate) return normalizedStartFen;
    try {
      return normalizeFen(candidate);
    } catch {
      return normalizedStartFen;
    }
  }, [currentBoardFen, existingRepertoire?.rootFen, normalizedStartFen]);

  const effectiveBoardSanPath: string[] = useMemo(() => {
    if (currentBoardSanPath && currentBoardSanPath.length > 0) {
      return currentBoardSanPath;
    }
    if (!effectiveCurrentBoardFen) return [];
    return findSanPathToFen(existingRepertoire, effectiveCurrentBoardFen).map((s) => s.label);
  }, [currentBoardSanPath, existingRepertoire, effectiveCurrentBoardFen]);

  const lockedStemSlice: OpeningStemPly[] = useMemo(
    () => (anchorMode === 'tabiya' || anchorMode === 'fill-gaps' ? detectedStem.fullTrail.slice(0, lockedPlyCount) : []),
    [anchorMode, detectedStem.fullTrail, lockedPlyCount],
  );

  const effectiveAnchorFen: NormalizedFen | null = useMemo(() => {
    if (anchorMode === 'current-board') {
      return effectiveCurrentBoardFen ?? normalizedStartFen;
    }
    if (lockedStemSlice.length > 0) {
      return lockedStemSlice[lockedStemSlice.length - 1]!.fenAfter;
    }
    return normalizedStartFen;
  }, [anchorMode, effectiveCurrentBoardFen, lockedStemSlice, normalizedStartFen]);

  const config: VenomConfig = useMemo(
    () => ({
      ratings: [...ratings].sort((a, b) => a - b),
      speeds: [...speeds],
      style,
      minOpponentFreq: minOpponentFreqPct / 100,
      minSurpriseFreq: minSurprisePct / 100,
      maxSurpriseFreq: maxSurprisePct / 100,
      maxEvalDropCp,
      maxDepthPlies,
      minCandidateGames,
      sharpnessWeight,
      explorerDb,
    }),
    [
      ratings,
      speeds,
      explorerDb,
      style,
      minOpponentFreqPct,
      minSurprisePct,
      maxSurprisePct,
      maxEvalDropCp,
      maxDepthPlies,
      minCandidateGames,
      sharpnessWeight,
    ],
  );

  /** Positions of the opening where the recorded move stays the only one of the user's own. */
  const trunkFens = useMemo(
    () => trunkPositions(existingRepertoire, lockedStemSlice.length > 0 ? lockedStemSlice : undefined),
    [existingRepertoire, lockedStemSlice],
  );

  /** Plies before the search anchor, so lines are numbered from the real move. */
  const anchorPlyOffset =
    anchorMode === 'current-board' ? effectiveBoardSanPath.length : lockedStemSlice.length;

  const validationError = useMemo(() => {
    if (fenError) return fenError;
    if (explorerDb === 'lichess' && ratings.length === 0) return 'Select at least one target Lichess rating bracket.';
    if (explorerDb === 'lichess' && speeds.length === 0) return 'Select at least one time control speed.';
    if (!name.trim()) return 'Enter a repertoire name.';
    if (anchorMode === 'fill-gaps' && !existingRepertoire) {
      return 'Fill Repertoire Gaps requires an active repertoire.';
    }
    return null;
  }, [fenError, explorerDb, ratings.length, speeds.length, name, anchorMode, existingRepertoire]);

  const isBusy = phase === 'crawling';
  const inputsLocked = phase !== 'idle';

  /* ----------------------------- input handlers ----------------------------- */

  const handlePresetChange = (nextId: string) => {
    setPresetId(nextId);
    const preset = OPENING_PRESETS.find((p) => p.id === nextId);
    if (preset) {
      setCustomFen(preset.fen);
      setLockedPlyCount(0);
      if (!existingRepertoire) setColor(preset.suggestedColor);
    }
  };

  const toggleRating = (bracket: number) => {
    setRatings((prev) =>
      prev.includes(bracket) ? prev.filter((r) => r !== bracket) : [...prev, bracket].sort((a, b) => a - b),
    );
  };

  const toggleSpeed = (spd: LichessSpeed) => {
    setSpeeds((prev) => (prev.includes(spd) ? prev.filter((s) => s !== spd) : [...prev, spd]));
  };

  const handleMinSurpriseChange = (pct: number) => {
    if (Number.isNaN(pct)) return;
    const clamped = Math.max(0.5, Math.min(30, pct));
    setMinSurprisePct(clamped);
    if (clamped > maxSurprisePct) setMaxSurprisePct(clamped);
  };

  const handleMaxSurpriseChange = (pct: number) => {
    if (Number.isNaN(pct)) return;
    const clamped = Math.max(0.5, Math.min(35, pct));
    setMaxSurprisePct(clamped);
    if (clamped < minSurprisePct) setMinSurprisePct(clamped);
  };

  /* --------------------------- Cyborg step engine --------------------------- */

  const fetchExplorerOrFallback = async (
    fen: NormalizedFen,
    signal: AbortSignal,
  ): Promise<LichessExplorerResponse> => {
    if (!sessionFallbackActiveRef.current) {
      try {
        return await explorerQueue.enqueue({
          fen,
          ratings: config.ratings,
          speeds: config.speeds,
          endpoint: config.explorerDb ?? 'lichess',
          signal,
        });
      } catch (err) {
        if (isLichessAuthError(err)) {
          sessionFallbackActiveRef.current = true;
          setAuthFallbackUsed(true);
        } else {
          throw err;
        }
      }
    }
    return synthesizeFallbackExplorerResponse({
      fen,
      personalBook: effectivePersonalBook,
      signal,
    });
  };

  const stepCyborgUntilDecision = async (
    baseRep: Repertoire,
    initialQueue: CyborgQueueItem[],
    signal: AbortSignal,
  ): Promise<{ repertoire: Repertoire; decision: CyborgDecision | null; queue: CyborgQueueItem[] }> => {
    const rep = cloneRepertoire(baseRep);
    const queueItems = [...initialQueue];
    const rootBlackToMove = rep.rootFen.split(' ')[1] === 'b';


    while (queueItems.length > 0) {
      if (signal.aborted) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      }

      const item = queueItems.shift()!;
      const remaining = config.maxDepthPlies - item.ply;
      if (!item.isGapTarget && remaining <= 0) continue;

      const prevRemaining = visitedPliesRef.current.get(item.fen);
      if (!item.isGapTarget && prevRemaining !== undefined && prevRemaining >= remaining) {
        continue;
      }
      visitedPliesRef.current.set(item.fen, Math.max(1, remaining));

      const node = ensureNodeOnRepertoire(rep, item.fen);
      setProgressNodes(Object.keys(rep.nodes).length);

      if (node.turn !== color) {
        const response = await fetchExplorerOrFallback(item.fen, signal);
        const replies = selectPersonalBiasedOpponentReplies(
          item.fen,
          response,
          config,
          effectivePersonalBook,
        );
        const personalOppGamesByUci = getPersonalOpponentMoveCounts(
          item.fen,
          effectivePersonalBook,
        );
        const childItems: CyborgQueueItem[] = [];
        for (const reply of replies) {
          ensureNodeOnRepertoire(rep, reply.nextFen);
          if (!node.edges.some((e) => e.uci === reply.uci)) {
            node.edges.push(reply);
          }
          childItems.push({
            fen: reply.nextFen,
            ply: item.ply + 1,
            lineSan: [
              ...item.lineSan,
              formatPlySan(node.turn, item.ply + anchorPlyOffset, reply.san, rootBlackToMove),
            ],
            facedOpponentMoveGames: personalOppGamesByUci[reply.uci],
          });
        }
        setProgressNodes(Object.keys(rep.nodes).length);
        queueItems.unshift(...childItems);
        continue;
      }

      // Another move order led back into the opening: its move is settled, so go on behind it.
      if (item.ply > 0 && trunkFens.has(item.fen)) {
        queueItems.unshift(
          ...node.edges.map((edge) => ({
            fen: edge.nextFen,
            ply: item.ply + 1,
            lineSan: [
              ...item.lineSan,
              formatPlySan(node.turn, item.ply + anchorPlyOffset, edge.san, rootBlackToMove),
            ],
          })),
        );
        continue;
      }

      const branchOptions: AutoBuildBranchOptions = {
        id: rep.id,
        name: rep.name,
        color,
        fen: item.fen,
        repertoire: cloneRepertoire(rep),
        config: { ...config, maxDepthPlies: Math.max(1, remaining) },
        mode: 'cyborg',
        cyborgTopN: antiDryForceSharpness ? 8 : 3,
        evaluateMoveDropCp: effectiveEvaluateMoveDropCp,
        queue: explorerQueue,
        fallbackOnAuthError: true,
        onAuthFallback: () => {
          sessionFallbackActiveRef.current = true;
          setAuthFallbackUsed(true);
        },
        signal,
        now: now(),
      };
      if (effectivePersonalBook) {
        branchOptions.personalBook = effectivePersonalBook;
      }

      const queryResult = await buildBranchFn(branchOptions);
      if (queryResult.usedFallback) {
        sessionFallbackActiveRef.current = true;
        setAuthFallbackUsed(true);
      }

      const explorerResponse = await fetchExplorerOrFallback(item.fen, signal);

      const soundCandidates = await rankUserNodeCandidates(
        item.fen,
        color,
        explorerResponse,
        config,
        evaluateMoveDropCp,
        effectivePersonalBook,
        item.ply,
        signal,
      );

      const rawCandidates =
        soundCandidates.length > 0 ? soundCandidates : queryResult.topCandidates;

      const minReqGames = computeEffectiveMinGames(minCandidateGames, item.ply);
      const sampleFilteredCandidates = rawCandidates.filter(
        (cand) => cand.gameCount === undefined || cand.gameCount >= minReqGames,
      );

      const sharpnessByUci = evaluateCandidatesSharpness(sampleFilteredCandidates, explorerResponse);
      const { filtered, removedCount } = filterAntiDryCandidates(
        sampleFilteredCandidates,
        sharpnessByUci,
        antiDryForceSharpness,
        minOpponentCliffCp,
      );
      const candidates = filtered.slice(0, 3);
      const pickRates = await resolveCandidatePickRates(item.fen, candidates, config, explorerQueue);
      const personalHabit = detectPersonalHabitAtNode(item.fen, effectivePersonalBook);

      return {
        repertoire: rep,
        decision: {
          fen: item.fen,
          ply: item.ply,
          lineSan: item.lineSan,
          candidates,
          pickRates,
          sharpnessByUci,
          filteredDryCount: removedCount,
          personalHabit,
          facedOpponentMoveGames: item.facedOpponentMoveGames,
        },
        queue: queueItems,
      };
    }

    finalizeRepertoireCards(rep, now());
    return { repertoire: rep, decision: null, queue: [] };
  };

  /* ------------------------------- run actions ------------------------------ */

  const startAbortable = (): AbortController => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    return ctrl;
  };

  const materializeLockedStemOnRep = (rep: Repertoire, stem: OpeningStemPly[]): void => {
    for (const step of stem) {
      const node = ensureNodeOnRepertoire(rep, step.fenBefore);
      ensureNodeOnRepertoire(rep, step.fenAfter);
      if (!node.edges.some((e) => e.uci === step.uci)) {
        node.edges.push({
          uci: step.uci,
          san: step.san,
          nextFen: step.fenAfter,
          nags: [],
          annotations: { arrows: [], circles: [] },
        });
      }
    }
  };

  const handleRunAuto = async () => {
    if (validationError || !effectiveAnchorFen) return;
    const ctrl = startAbortable();
    setError(null);
    setDecision(null);
    setPendingQueue([]);
    setDiscoveredGaps([]);
    setProgressNodes(existingRepertoire ? Object.keys(existingRepertoire.nodes).length : 1);
    setPhase('crawling');

    try {
      const branchOptions: AutoBuildBranchOptions = {
        id: existingRepertoire?.id,
        name: name.trim(),
        color,
        fen: effectiveAnchorFen,
        anchorMode,
        anchorFen: effectiveAnchorFen,
        lockedStem: lockedStemSlice.length > 0 ? lockedStemSlice : undefined,
        repertoire: existingRepertoire ? cloneRepertoire(existingRepertoire) : undefined,
        config,
        mode: 'auto',
        evaluateMoveDropCp: effectiveEvaluateMoveDropCp,
        queue: explorerQueue,
        fallbackOnAuthError: true,
        onAuthFallback: () => {
          sessionFallbackActiveRef.current = true;
          setAuthFallbackUsed(true);
        },
        signal: ctrl.signal,
        onProgress: (count) => setProgressNodes(count),
        now: now(),
      };
      if (effectivePersonalBook) {
        branchOptions.personalBook = effectivePersonalBook;
      }

      const result = await buildBranchFn(branchOptions);
      if (result.usedFallback) {
        sessionFallbackActiveRef.current = true;
        setAuthFallbackUsed(true);
      }
      if (result.gapsFound) {
        setDiscoveredGaps(result.gapsFound);
      }

      const merged = mergeRepertoires(existingRepertoire, result.repertoire);
      finalizeRepertoireCards(merged, now());
      setWorkingRepertoire(merged);
      setProgressNodes(Object.keys(merged.nodes).length);
      setPhase('ready');
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        setPhase('idle');
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      setPhase('idle');
    }
  };

  const handleStartCyborg = async () => {
    if (validationError || !effectiveAnchorFen) return;
    const ctrl = startAbortable();
    setError(null);
    setDiscoveredGaps([]);
    visitedPliesRef.current = new Map();

    const baseRep = existingRepertoire
      ? cloneRepertoire(existingRepertoire)
      : createEmptyRepertoire(name.trim(), color, normalizedStartFen ?? effectiveAnchorFen, now());
    baseRep.name = name.trim();
    if (lockedStemSlice.length > 0) {
      materializeLockedStemOnRep(baseRep, lockedStemSlice);
    }
    ensureNodeOnRepertoire(baseRep, effectiveAnchorFen);

    setProgressNodes(Object.keys(baseRep.nodes).length);
    setPhase('crawling');

    try {
      let initialQueue: CyborgQueueItem[];

      if (anchorMode === 'fill-gaps' && existingRepertoire) {
        const gaps = await scanRepertoireGaps({
          repertoire: baseRep,
          config,
          anchorFen: effectiveAnchorFen,
          queue: explorerQueue,
          evaluateMoveDropCp: effectiveEvaluateMoveDropCp,
          personalBook: effectivePersonalBook,
          fallbackOnAuthError: true,
          onAuthFallback: () => {
            sessionFallbackActiveRef.current = true;
            setAuthFallbackUsed(true);
          },
          signal: ctrl.signal,
        });
        setDiscoveredGaps(gaps);

        const stemLabels = lockedStemSlice.map((s) => s.label);
        initialQueue = gaps.map((gap) => {
          const oppNode = ensureNodeOnRepertoire(baseRep, gap.opponentNodeFen);
          ensureNodeOnRepertoire(baseRep, gap.userTargetFen);
          if (!oppNode.edges.some((e) => e.uci === gap.opponentMoveUci)) {
            oppNode.edges.push({
              uci: gap.opponentMoveUci,
              san: gap.opponentMoveSan,
              nextFen: gap.userTargetFen,
              nags: [],
              annotations: { arrows: [], circles: [] },
              gameCount: gap.opponentMoveGames,
            });
          }
          return {
            fen: gap.userTargetFen,
            ply: gap.depthFromAnchor + 1,
            lineSan: [...stemLabels, ...gap.moveHistorySan],
            isGapTarget: true,
          };
        });
      } else {
        const initialLineSan =
          anchorMode === 'current-board'
            ? effectiveBoardSanPath
            : lockedStemSlice.map((s) => s.label);
        initialQueue = [{ fen: effectiveAnchorFen, ply: 0, lineSan: initialLineSan }];
      }

      const stepped = await stepCyborgUntilDecision(baseRep, initialQueue, ctrl.signal);
      setWorkingRepertoire(stepped.repertoire);
      setDecision(stepped.decision);
      setPendingQueue(stepped.queue);
      setPhase(stepped.decision ? 'cyborg-decision' : 'ready');
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        setPhase('idle');
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      setPhase('idle');
    }
  };

  const handleSelectCandidate = async (candidate: RepertoireEdge) => {
    if (!workingRepertoire || !decision) return;
    const ctrl = startAbortable();
    setError(null);

    const updated = cloneRepertoire(workingRepertoire);
    const node = ensureNodeOnRepertoire(updated, decision.fen);
    ensureNodeOnRepertoire(updated, candidate.nextFen);
    upsertEdgeOnNode(node, candidate);
    if (!node.card) {
      node.card = fromFsrsCard(createEmptyCard(now()), {
        nodeFen: node.fen,
        repertoireId: updated.id,
      });
    }

    const rootBlackToMove = updated.rootFen.split(' ')[1] === 'b';
    const nextQueue: CyborgQueueItem[] = [
      {
        fen: candidate.nextFen,
        ply: decision.ply + 1,
        lineSan: [
          ...decision.lineSan,
          formatPlySan(color, decision.ply + anchorPlyOffset, candidate.san, rootBlackToMove),
        ],
      },
      ...pendingQueue,
    ];

    setPhase('crawling');
    try {
      const stepped = await stepCyborgUntilDecision(updated, nextQueue, ctrl.signal);
      setWorkingRepertoire(stepped.repertoire);
      setDecision(stepped.decision);
      setPendingQueue(stepped.queue);
      setPhase(stepped.decision ? 'cyborg-decision' : 'ready');
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        setPhase('cyborg-decision');
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      setPhase('cyborg-decision');
    }
  };

  const handleSkipDecision = async () => {
    if (!workingRepertoire || !decision) return;
    const ctrl = startAbortable();
    setError(null);
    setPhase('crawling');
    try {
      const stepped = await stepCyborgUntilDecision(workingRepertoire, pendingQueue, ctrl.signal);
      setWorkingRepertoire(stepped.repertoire);
      setDecision(stepped.decision);
      setPendingQueue(stepped.queue);
      setPhase(stepped.decision ? 'cyborg-decision' : 'ready');
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        setPhase('cyborg-decision');
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      setPhase('cyborg-decision');
    }
  };

  const handleAutoCrawlRemaining = async () => {
    if (!workingRepertoire) return;
    const ctrl = startAbortable();
    setError(null);
    setPhase('crawling');

    try {
      let acc = cloneRepertoire(workingRepertoire);
      const targets: Array<{ fen: NormalizedFen; ply: number }> = [];
      if (decision) targets.push({ fen: decision.fen, ply: decision.ply });
      for (const item of pendingQueue) targets.push({ fen: item.fen, ply: item.ply });

      for (const target of targets) {
        if (target.ply >= config.maxDepthPlies) continue;
        const remainingPlies = config.maxDepthPlies - target.ply;
        const branchOptions: AutoBuildBranchOptions = {
          id: acc.id,
          name: acc.name,
          color,
          fen: target.fen,
          repertoire: acc,
          config: { ...config, maxDepthPlies: remainingPlies },
          mode: 'auto',
          evaluateMoveDropCp: effectiveEvaluateMoveDropCp,
          queue: explorerQueue,
          fallbackOnAuthError: true,
          onAuthFallback: () => {
            sessionFallbackActiveRef.current = true;
            setAuthFallbackUsed(true);
          },
          signal: ctrl.signal,
          onProgress: (count) => setProgressNodes(count),
          now: now(),
        };
        if (effectivePersonalBook) {
          branchOptions.personalBook = effectivePersonalBook;
        }
        const res = await buildBranchFn(branchOptions);
        if (res.usedFallback) {
          sessionFallbackActiveRef.current = true;
          setAuthFallbackUsed(true);
        }
        acc = mergeRepertoires(acc, res.repertoire);
      }

      finalizeRepertoireCards(acc, now());
      setWorkingRepertoire(acc);
      setDecision(null);
      setPendingQueue([]);
      setProgressNodes(Object.keys(acc.nodes).length);
      setPhase('ready');
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        setPhase(decision ? 'cyborg-decision' : 'ready');
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      setPhase(decision ? 'cyborg-decision' : 'ready');
    }
  };

  const handleAddCandidateDirectly = (candidate: RepertoireEdge) => {
    if (!workingRepertoire || !decision) return;
    const updated = cloneRepertoire(workingRepertoire);
    const node = ensureNodeOnRepertoire(updated, decision.fen);
    ensureNodeOnRepertoire(updated, candidate.nextFen);
    upsertEdgeOnNode(node, candidate);
    if (!node.card) {
      node.card = fromFsrsCard(createEmptyCard(now()), {
        nodeFen: node.fen,
        repertoireId: updated.id,
      });
    }
    finalizeRepertoireCards(updated, now());
    onComplete(updated);
  };

  const handleSave = () => {
    if (!workingRepertoire) return;
    const finalized = cloneRepertoire(workingRepertoire);
    finalizeRepertoireCards(finalized, now());
    onComplete(finalized);
  };

  const handleResetToConfig = () => {
    abortRef.current?.abort();
    setPhase('idle');
    setError(null);
    setDecision(null);
    setPendingQueue([]);
    setWorkingRepertoire(null);
    visitedPliesRef.current = new Map();
  };

  const handleCancelCrawl = () => {
    abortRef.current?.abort();
  };

  const canSave = workingRepertoire !== null && countTotalEdges(workingRepertoire) > 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-0 backdrop-blur-xs sm:items-center sm:p-4"
      data-testid="auto-builder-backdrop"
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Lichess Auto-Builder"
        data-testid="auto-builder-modal"
        className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl bg-neutral-900 text-neutral-100 shadow-2xl ring-1 ring-white/15 sm:rounded-2xl"
      >
        <header className="flex items-center justify-between border-b border-white/10 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Sparkles className="h-5 w-5 text-violet-400" aria-hidden="true" />
            <div>
              <h2 className="text-lg font-semibold leading-tight">Lichess Opening Auto-Builder</h2>
              <p className="text-xs text-neutral-400">
                Venom Score repertoire crawler &amp; interactive Cyborg branch selector
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowTokenPanel((v) => !v)}
              aria-label={
                authFallbackUsed
                  ? 'Lichess API Token (401 Fallback active)'
                  : hasLichessToken
                    ? 'Lichess API Token configured'
                    : 'Configure Lichess API Token'
              }
              aria-expanded={showTokenPanel || !hasLichessToken || authFallbackUsed}
              className={clsx(
                'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium ring-1 transition',
                authFallbackUsed
                  ? 'bg-amber-500/15 text-amber-200 ring-amber-400/40 hover:bg-amber-500/25'
                  : hasLichessToken
                    ? 'bg-emerald-500/15 text-emerald-200 ring-emerald-400/35 hover:bg-emerald-500/25'
                    : 'bg-sky-500/15 text-sky-200 ring-sky-400/40 hover:bg-sky-500/25',
              )}
            >
              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">
                {authFallbackUsed ? '401 Fallback' : hasLichessToken ? 'Token ✓' : 'API Token'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                abortRef.current?.abort();
                onClose();
              }}
              aria-label="Close Auto-Builder"
              className="rounded-full p-2 text-neutral-300 hover:bg-white/10 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </header>

        <div className="flex-1 space-y-5 overflow-y-auto p-5 text-sm">
          {error && (
            <div role="alert" className="rounded-xl bg-red-950/70 p-3 text-red-200 ring-1 ring-red-400/40">
              {error}
            </div>
          )}

          {(showTokenPanel || !hasLichessToken || authFallbackUsed) && (
            <LichessTokenConfig
              compact
              authErrorOccurred={authFallbackUsed}
              fallbackActive={authFallbackUsed}
              onTokenSaved={(tok) => {
                if (tok) {
                  sessionFallbackActiveRef.current = false;
                  setAuthFallbackUsed(false);
                }
              }}
            />
          )}

          <div className={clsx('space-y-4', inputsLocked && 'opacity-70')}>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <label className="block sm:col-span-2">
                <span className="mb-1 block text-xs font-medium uppercase tracking-wide text-neutral-400">
                  Repertoire Name
                </span>
                <input
                  type="text"
                  value={name}
                  disabled={inputsLocked}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Sicilian Venom"
                  aria-label="Repertoire Name"
                  className="w-full rounded-lg bg-neutral-950 px-3 py-2 text-neutral-100 ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-violet-400 disabled:cursor-not-allowed"
                />
              </label>

              <div>
                <span className="mb-1 block text-xs font-medium uppercase tracking-wide text-neutral-400">
                  Play As
                </span>
                <div className="grid grid-cols-2 gap-2" role="group" aria-label="Repertoire Color">
                  {(['w', 'b'] as const).map((c) => (
                    <button
                      key={c}
                      type="button"
                      disabled={inputsLocked || Boolean(existingRepertoire)}
                      aria-pressed={color === c}
                      onClick={() => setColor(c)}
                      className={clsx(
                        'rounded-lg px-3 py-2 text-xs font-semibold ring-1 transition',
                        color === c
                          ? 'bg-violet-600 text-white ring-violet-400'
                          : 'bg-neutral-950 text-neutral-300 ring-white/15 hover:bg-white/10',
                        (inputsLocked || Boolean(existingRepertoire)) && 'cursor-not-allowed',
                      )}
                    >
                      {c === 'w' ? 'White' : 'Black'}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="mb-1 block text-xs font-medium uppercase tracking-wide text-neutral-400">
                  Opening Preset
                </span>
                <select
                  value={presetId}
                  disabled={inputsLocked}
                  onChange={(e) => handlePresetChange(e.target.value)}
                  aria-label="Opening Preset"
                  className="w-full rounded-lg bg-neutral-950 px-3 py-2 text-neutral-100 ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-violet-400 disabled:cursor-not-allowed"
                >
                  {OPENING_PRESETS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                  <option value="custom">Custom FEN</option>
                </select>
              </label>

              <label className="block">
                <span className="mb-1 block text-xs font-medium uppercase tracking-wide text-neutral-400">
                  Starting FEN
                </span>
                <input
                  type="text"
                  value={presetId === 'custom' ? customFen : (activePreset?.fen ?? customFen)}
                  disabled={inputsLocked}
                  onChange={(e) => {
                    setPresetId('custom');
                    setCustomFen(e.target.value);
                    setLockedPlyCount(0);
                  }}
                  aria-label="Starting FEN"
                  className="w-full rounded-lg bg-neutral-950 px-3 py-2 font-mono text-xs text-neutral-200 ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-violet-400 disabled:cursor-not-allowed"
                />
              </label>
            </div>

            {/* Search Anchor Mode (Tabiya Stem Lock / Current Board / Fill Repertoire Gaps) */}
            <div className="space-y-3 rounded-xl bg-neutral-950/70 p-3.5 ring-1 ring-white/10">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium uppercase tracking-wide text-neutral-400">
                  Search Anchor Mode
                </span>
                <span
                  data-testid="locked-trunk-badge"
                  className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-violet-500/20 px-2.5 py-1 text-[11px] font-semibold text-violet-100 ring-1 ring-violet-400/50"
                >
                  <Lock className="h-3 w-3 shrink-0 text-violet-300" aria-hidden="true" />
                  <span className="truncate font-mono">
                    {anchorMode === 'current-board'
                      ? `Board Anchor: ${effectiveBoardSanPath.length > 0 ? effectiveBoardSanPath.join(' ') : 'Root'}`
                      : `Locked Trunk: ${lockedStemSlice.length > 0 ? formatStemLine(lockedStemSlice) : 'Starting Position'}`}
                  </span>
                </span>
              </div>
              {effectiveAnchorFen && (
                <div
                  data-testid="effective-anchor-fen"
                  className="truncate font-mono text-[10px] text-neutral-500"
                >
                  Anchor: {effectiveAnchorFen}
                </div>
              )}

              <div
                className="grid grid-cols-1 gap-2 sm:grid-cols-3"
                role="group"
                aria-label="Search Anchor Mode"
                data-testid="search-anchor-mode-group"
              >
                <button
                  type="button"
                  disabled={inputsLocked}
                  data-testid="anchor-mode-tabiya"
                  aria-pressed={anchorMode === 'tabiya'}
                  onClick={() => setAnchorMode('tabiya')}
                  className={clsx(
                    'rounded-xl p-2.5 text-left ring-1 transition',
                    anchorMode === 'tabiya'
                      ? 'bg-violet-500/20 text-violet-100 ring-violet-400/70'
                      : 'bg-neutral-900/80 text-neutral-300 ring-white/10 hover:bg-white/5',
                  )}
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <Lock className="h-3.5 w-3.5 text-violet-300" aria-hidden="true" />
                    <span>Lock Opening Stem</span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-neutral-400">
                    Preserves defining tabiya moves; searches sidelines after anchor.
                  </div>
                </button>

                <button
                  type="button"
                  disabled={inputsLocked}
                  data-testid="anchor-mode-current-board"
                  aria-pressed={anchorMode === 'current-board'}
                  onClick={() => setAnchorMode('current-board')}
                  className={clsx(
                    'rounded-xl p-2.5 text-left ring-1 transition',
                    anchorMode === 'current-board'
                      ? 'bg-sky-500/20 text-sky-100 ring-sky-400/70'
                      : 'bg-neutral-900/80 text-neutral-300 ring-white/10 hover:bg-white/5',
                  )}
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <MapPin className="h-3.5 w-3.5 text-sky-300" aria-hidden="true" />
                    <span>Current Board Position</span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-neutral-400">
                    Anchors Venom search at the position currently selected on your board.
                  </div>
                </button>

                <button
                  type="button"
                  disabled={inputsLocked || !existingRepertoire}
                  data-testid="anchor-mode-fill-gaps"
                  aria-pressed={anchorMode === 'fill-gaps'}
                  onClick={() => setAnchorMode('fill-gaps')}
                  className={clsx(
                    'rounded-xl p-2.5 text-left ring-1 transition disabled:cursor-not-allowed disabled:opacity-45',
                    anchorMode === 'fill-gaps'
                      ? 'bg-emerald-500/20 text-emerald-100 ring-emerald-400/70'
                      : 'bg-neutral-900/80 text-neutral-300 ring-white/10 hover:bg-white/5',
                  )}
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <SearchCheck className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                    <span>Fill Repertoire Gaps</span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-neutral-400">
                    Finds uncovered opponent replies after the tabiya and fills the best Venom reply.
                  </div>
                </button>
              </div>

              {(anchorMode === 'tabiya' || anchorMode === 'fill-gaps') && (
                <div
                  data-testid="locked-stem-panel"
                  className="space-y-2 rounded-lg bg-neutral-900/90 p-2.5 ring-1 ring-white/10"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div data-testid="locked-stem-summary" className="font-medium text-neutral-200">
                      <span className="text-violet-300">Locked Stem: </span>
                      <span className="font-mono">
                        {lockedStemSlice.length > 0
                          ? formatStemLine(lockedStemSlice)
                          : 'None (searching from Starting FEN)'}
                      </span>
                    </div>
                    {detectedStem.fullTrail.length > 0 && (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={inputsLocked || lockedPlyCount <= 0}
                          onClick={() => setLockedPlyCount((c) => Math.max(0, c - 1))}
                          aria-label="Unlock previous stem ply"
                          data-testid="stem-unlock-ply-btn"
                          className="inline-flex h-6 w-6 items-center justify-center rounded bg-white/5 text-neutral-300 ring-1 ring-white/15 hover:bg-white/10 disabled:opacity-35"
                        >
                          <Minus className="h-3 w-3" />
                        </button>
                        <span className="px-1.5 font-mono text-[11px] text-neutral-400">
                          {lockedPlyCount}/{detectedStem.fullTrail.length} plies
                        </span>
                        <button
                          type="button"
                          disabled={inputsLocked || lockedPlyCount >= detectedStem.fullTrail.length}
                          onClick={() =>
                            setLockedPlyCount((c) => Math.min(detectedStem.fullTrail.length, c + 1))
                          }
                          aria-label="Lock next stem ply"
                          data-testid="stem-lock-ply-btn"
                          className="inline-flex h-6 w-6 items-center justify-center rounded bg-white/5 text-neutral-300 ring-1 ring-white/15 hover:bg-white/10 disabled:opacity-35"
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>

                  {detectedStem.fullTrail.length > 0 && (
                    <div className="flex flex-wrap gap-1.5" data-testid="locked-stem-trail">
                      {detectedStem.fullTrail.map((step, idx) => {
                        const isLocked = idx < lockedPlyCount;
                        return (
                          <button
                            key={`${step.ply}-${step.uci}`}
                            type="button"
                            disabled={inputsLocked}
                            onClick={() => setLockedPlyCount(idx + 1)}
                            data-testid={`stem-pill-${step.ply}`}
                            className={clsx(
                              'rounded-md px-2 py-0.5 font-mono text-[11px] ring-1 transition',
                              isLocked
                                ? 'bg-violet-500/25 font-semibold text-violet-100 ring-violet-400/50'
                                : 'bg-neutral-950 text-neutral-400 ring-white/10 hover:bg-white/5',
                            )}
                          >
                            {step.label}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {anchorMode === 'current-board' && (
                <div
                  data-testid="current-board-anchor-panel"
                  className="space-y-1 rounded-lg bg-neutral-900/90 p-2.5 text-xs ring-1 ring-sky-400/30"
                >
                  <div className="font-medium text-sky-200">
                    Board Path:{' '}
                    <span className="font-mono text-white">
                      {effectiveBoardSanPath.length > 0
                        ? effectiveBoardSanPath.join(' ')
                        : 'Root position'}
                    </span>
                  </div>
                  <div className="truncate font-mono text-[11px] text-neutral-400">
                    {effectiveCurrentBoardFen}
                  </div>
                </div>
              )}

              {anchorMode === 'fill-gaps' && (
                <div
                  data-testid="fill-gaps-anchor-panel"
                  className="rounded-lg bg-neutral-900/90 p-2.5 text-xs text-emerald-200 ring-1 ring-emerald-400/30"
                >
                  Scans all repertoire branches after{' '}
                  <span className="font-mono font-semibold text-white">
                    {lockedStemSlice.length > 0 ? formatStemLine(lockedStemSlice) : 'root'}
                  </span>{' '}
                  for opponent replies ≥ {minOpponentFreqPct}% frequency and ≥{' '}
                  {minCandidateGames.toLocaleString('en-US')} games with no user reply recorded.
                </div>
              )}
            </div>

            <div>
              <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-neutral-400">
                Opening Database
              </span>
              <div
                role="radiogroup"
                aria-label="Opening Database"
                className="inline-flex rounded-lg bg-neutral-950 p-0.5 ring-1 ring-white/10"
              >
                {(
                  [
                    { id: 'lichess', label: 'Lichess players' },
                    { id: 'masters', label: 'Masters (OTB)' },
                  ] as const
                ).map((db) => (
                  <button
                    key={db.id}
                    type="button"
                    role="radio"
                    data-testid={`explorer-db-${db.id}`}
                    aria-checked={explorerDb === db.id}
                    disabled={inputsLocked}
                    onClick={() => setExplorerDb(db.id)}
                    className={clsx(
                      'rounded-md px-3 py-1 text-xs font-semibold transition',
                      explorerDb === db.id ? 'bg-violet-600 text-white' : 'text-neutral-300 hover:text-white',
                    )}
                  >
                    {db.label}
                  </button>
                ))}
              </div>
              {explorerDb === 'masters' && (
                <p className="mt-1.5 text-[11px] text-amber-200/90" data-testid="masters-db-note">
                  Masters games ignore the rating and speed filters, and there are far fewer of them. If few candidates
                  appear, lower the minimum candidate games.
                </p>
              )}
            </div>

            <div
              className={clsx('grid grid-cols-1 gap-4 sm:grid-cols-2', explorerDb === 'masters' && 'opacity-40')}
              aria-disabled={explorerDb === 'masters'}
            >
              <div>
                <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-neutral-400">
                  Target Lichess Rating Brackets
                </span>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Target Lichess Rating Brackets">
                  {LICHESS_RATING_BRACKETS.map((r) => {
                    const active = ratings.includes(r);
                    return (
                      <button
                        key={r}
                        type="button"
                        disabled={inputsLocked}
                        aria-pressed={active}
                        onClick={() => toggleRating(r)}
                        className={clsx(
                          'rounded-full px-3 py-1 text-xs font-semibold ring-1 transition',
                          active
                            ? 'bg-emerald-500/20 text-emerald-200 ring-emerald-400/60'
                            : 'bg-neutral-950 text-neutral-400 ring-white/15 hover:bg-white/10',
                        )}
                      >
                        {r}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-neutral-400">
                  Speeds
                </span>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Speeds">
                  {LICHESS_SPEEDS.map((spd) => {
                    const active = speeds.includes(spd);
                    return (
                      <button
                        key={spd}
                        type="button"
                        disabled={inputsLocked}
                        aria-pressed={active}
                        onClick={() => toggleSpeed(spd)}
                        className={clsx(
                          'rounded-full px-3 py-1 text-xs font-semibold capitalize ring-1 transition',
                          active
                            ? 'bg-sky-500/20 text-sky-200 ring-sky-400/60'
                            : 'bg-neutral-950 text-neutral-400 ring-white/15 hover:bg-white/10',
                        )}
                      >
                        {spd}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div>
              <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-neutral-400">
                Style Preset
              </span>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" role="group" aria-label="Style Preset">
                {(['solid', 'sharp', 'venomous'] as const).map((preset) => {
                  const meta = STYLE_PRESET_META[preset];
                  const active = style === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      disabled={inputsLocked}
                      aria-pressed={active}
                      onClick={() => setStyle(preset)}
                      className={clsx(
                        'rounded-xl p-2.5 text-left ring-1 transition',
                        active
                          ? 'bg-violet-500/20 text-violet-100 ring-violet-400/70'
                          : 'bg-neutral-950 text-neutral-300 ring-white/10 hover:bg-white/5',
                      )}
                    >
                      <div className="text-xs font-semibold uppercase tracking-wide">{meta.label}</div>
                      <div className="mt-0.5 text-xs text-neutral-400">{meta.description}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 rounded-xl bg-neutral-950/70 p-3.5 ring-1 ring-white/10 sm:grid-cols-2">
              <label className="block">
                <div className="mb-1 flex items-center justify-between text-xs">
                  <span className="font-medium text-neutral-300">Min Opponent Frequency</span>
                  <span className="font-mono text-violet-300" data-testid="min-opponent-freq-value">
                    {minOpponentFreqPct}%
                  </span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={30}
                  step={1}
                  disabled={inputsLocked}
                  value={minOpponentFreqPct}
                  onChange={(e) => setMinOpponentFreqPct(Number(e.target.value))}
                  aria-label="Min Opponent Frequency"
                  className="w-full accent-violet-500"
                />
              </label>

              <label className="block">
                <div className="mb-1 flex items-center justify-between text-xs">
                  <span className="font-medium text-neutral-300">Max Eval Drop (Stockfish Gate)</span>
                  <span className="font-mono text-emerald-300" data-testid="max-eval-drop-value">
                    {maxEvalDropCp} cp
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={150}
                  step={5}
                  disabled={inputsLocked}
                  value={maxEvalDropCp}
                  onChange={(e) => setMaxEvalDropCp(Number(e.target.value))}
                  aria-label="Max Eval Drop Centipawns"
                  className="w-full accent-emerald-500"
                />
              </label>

              <div>
                <div className="mb-1 flex items-center justify-between text-xs">
                  <span className="font-medium text-neutral-300">Surprise Pick-Rate Range</span>
                  <span className="font-mono text-amber-300" data-testid="surprise-range-value">
                    {minSurprisePct}% – {maxSurprisePct}%
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="text-[11px] text-neutral-400">Min %</span>
                    <input
                      type="number"
                      min={0.5}
                      max={30}
                      step={0.5}
                      disabled={inputsLocked}
                      value={minSurprisePct}
                      onChange={(e) => handleMinSurpriseChange(Number(e.target.value))}
                      aria-label="Min Surprise Pick Rate Percent"
                      className="mt-0.5 w-full rounded-md bg-neutral-900 px-2 py-1 text-xs ring-1 ring-white/15"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-neutral-400">Max %</span>
                    <input
                      type="number"
                      min={0.5}
                      max={35}
                      step={0.5}
                      disabled={inputsLocked}
                      value={maxSurprisePct}
                      onChange={(e) => handleMaxSurpriseChange(Number(e.target.value))}
                      aria-label="Max Surprise Pick Rate Percent"
                      className="mt-0.5 w-full rounded-md bg-neutral-900 px-2 py-1 text-xs ring-1 ring-white/15"
                    />
                  </label>
                </div>
              </div>

              <label className="block">
                <div className="mb-1 flex items-center justify-between text-xs">
                  <span className="font-medium text-neutral-300">Max Depth (Plies)</span>
                  <span className="font-mono text-sky-300" data-testid="max-depth-value">
                    {maxDepthPlies} plies
                  </span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={20}
                  step={1}
                  disabled={inputsLocked}
                  value={maxDepthPlies}
                  onChange={(e) => setMaxDepthPlies(Number(e.target.value))}
                  aria-label="Max Depth Plies"
                  className="w-full accent-sky-500"
                />
              </label>

              <label className="block sm:col-span-2">
                <div className="mb-1 flex items-center justify-between text-xs">
                  <span className="font-medium text-neutral-300">
                    Min Candidate Sample Size (Eliminates Flukes)
                  </span>
                  <span className="font-mono text-emerald-300" data-testid="min-candidate-games-value">
                    {minCandidateGames.toLocaleString('en-US')} games
                  </span>
                </div>
                <select
                  value={minCandidateGames}
                  disabled={inputsLocked}
                  onChange={(e) => setMinCandidateGames(Number(e.target.value))}
                  aria-label="Min Candidate Games"
                  data-testid="min-candidate-games-select"
                  className="w-full rounded-lg bg-neutral-900 px-3 py-1.5 text-xs text-neutral-100 ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-emerald-400 disabled:cursor-not-allowed"
                >
                  {MIN_CANDIDATE_GAMES_PRESETS.map((n) => (
                    <option key={n} value={n}>
                      {n.toLocaleString('en-US')} minimum games (Bayesian + 95% Wilson gate)
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {/* Personal Book Bias & Anti-Dry / Force Sharpness Controls */}
            <div className="grid grid-cols-1 gap-3.5 rounded-xl bg-neutral-950/70 p-3.5 ring-1 ring-white/10 sm:grid-cols-2">
              <div className="flex flex-col justify-between gap-2 rounded-lg bg-neutral-900/80 p-3 ring-1 ring-white/10">
                <label className="flex cursor-pointer items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-violet-200">
                      <UserCheck className="h-3.5 w-3.5 text-violet-400" aria-hidden="true" />
                      <span>Bias by My Personal Games (OpeningTree Book)</span>
                    </div>
                    <p className="text-[11px] leading-relaxed text-neutral-400">
                      Prioritizes opponent replies you actually face in your indexed games and highlights where the builder replaces your existing habits.
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    role="switch"
                    disabled={inputsLocked}
                    checked={biasByPersonalBook}
                    onChange={(e) => setBiasByPersonalBook(e.target.checked)}
                    aria-label="Bias by My Personal Games (OpeningTree Book)"
                    data-testid="toggle-personal-bias"
                    className="mt-0.5 h-4 w-4 shrink-0 rounded accent-violet-500"
                  />
                </label>

                <div
                  data-testid="personal-book-status"
                  className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-2 text-[11px]"
                >
                  {activePersonalBook ? (
                    <span className="text-emerald-300">
                      @{activePersonalBook.username} ({activePersonalBook.platform}) •{' '}
                      {activePersonalBook.totalGamesIndexed} games indexed
                    </span>
                  ) : (
                    <span className="text-neutral-500">
                      No PersonalBook loaded for {color === 'w' ? 'White' : 'Black'}
                    </span>
                  )}
                  <span
                    className={clsx(
                      'rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase',
                      biasByPersonalBook
                        ? 'bg-violet-500/20 text-violet-200 ring-1 ring-violet-400/40'
                        : 'bg-neutral-800 text-neutral-400',
                    )}
                  >
                    {biasByPersonalBook ? 'Personal Bias ON' : 'Personal Bias OFF'}
                  </span>
                </div>
              </div>

              <div className="flex flex-col justify-between gap-2.5 rounded-lg bg-neutral-900/80 p-3 ring-1 ring-white/10">
                <label className="flex cursor-pointer items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-200">
                      <Flame className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
                      <span>Anti-Dry / Force Sharpness</span>
                    </div>
                    <p className="text-[11px] leading-relaxed text-neutral-400">
                      Filters out high-draw (&gt;45%) and flat-eval symmetrical lines using Stockfish MultiPV sharpness &amp; opponent cliff.
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    role="switch"
                    disabled={inputsLocked}
                    checked={antiDryForceSharpness}
                    onChange={(e) => setAntiDryForceSharpness(e.target.checked)}
                    aria-label="Anti-Dry / Force Sharpness"
                    data-testid="toggle-anti-dry"
                    className="mt-0.5 h-4 w-4 shrink-0 rounded accent-amber-500"
                  />
                </label>

                <label className="block border-t border-white/10 pt-2">
                  <div className="mb-1 flex items-center justify-between text-xs">
                    <span className="font-medium text-neutral-300">Min Opponent Cliff (cp)</span>
                    <span className="font-mono text-amber-300" data-testid="min-opponent-cliff-value">
                      {minOpponentCliffCp} cp
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={150}
                    step={5}
                    disabled={inputsLocked}
                    value={minOpponentCliffCp}
                    onChange={(e) => setMinOpponentCliffCp(Number(e.target.value))}
                    aria-label="Min Opponent Cliff (cp)"
                    data-testid="min-opponent-cliff-slider"
                    className="w-full accent-amber-500"
                  />
                </label>

                <label className="block border-t border-white/10 pt-2">
                  <div className="mb-1 flex items-center justify-between text-xs">
                    <span className="font-medium text-neutral-300">Sharpness Weight</span>
                    <span className="font-mono text-sky-300" data-testid="sharpness-weight-value">
                      {sharpnessWeight.toFixed(1)}×
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.5}
                    max={2.0}
                    step={0.1}
                    disabled={inputsLocked}
                    value={sharpnessWeight}
                    onChange={(e) => setSharpnessWeight(Number(e.target.value))}
                    aria-label="Sharpness Weight"
                    data-testid="sharpness-weight-slider"
                    className="w-full accent-sky-500"
                  />
                </label>
              </div>
            </div>

            {validationError && (
              <p role="alert" className="text-xs text-amber-300">
                {validationError}
              </p>
            )}
          </div>

          {phase === 'crawling' && (
            <div
              role="status"
              data-testid="crawl-progress"
              className="flex items-center justify-between rounded-xl bg-violet-950/40 p-4 ring-1 ring-violet-400/30"
            >
              <div className="flex items-center gap-3">
                <Loader2 className="h-5 w-5 animate-spin text-violet-300" />
                <div>
                  <div className="font-medium text-violet-100">Querying Lichess Opening Explorer…</div>
                  <div className="text-xs text-neutral-300">
                    Positions discovered: <span className="font-mono">{progressNodes}</span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={handleCancelCrawl}
                className="rounded-lg bg-white/10 px-3 py-1.5 text-xs font-medium hover:bg-white/20"
              >
                Cancel
              </button>
            </div>
          )}

          {phase === 'cyborg-decision' && decision && (
            <section
              aria-label="Cyborg Decision Node"
              data-testid="cyborg-panel"
              className="space-y-3 rounded-2xl bg-neutral-950 p-4 ring-1 ring-violet-400/40"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Bot className="h-4 w-4 text-violet-400" />
                  <h3 className="font-semibold text-violet-100">Cyborg Decision Node</h3>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-400">
                  {antiDryForceSharpness && decision.filteredDryCount > 0 && (
                    <span
                      data-testid="anti-dry-filtered-badge"
                      className="rounded bg-amber-500/20 px-2 py-0.5 font-medium text-amber-200 ring-1 ring-amber-400/40"
                    >
                      Filtered {decision.filteredDryCount} dry/flat{' '}
                      {decision.filteredDryCount === 1 ? 'line' : 'lines'}
                    </span>
                  )}
                  <span>Ply {decision.ply + 1} / {maxDepthPlies}</span>
                  <span>•</span>
                  <span>{pendingQueue.length} queued branches</span>
                </div>
              </div>

              <div className="rounded-lg bg-neutral-900 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="text-neutral-400">Line: </span>
                    <span className="font-medium text-neutral-100" data-testid="cyborg-line">
                      {decision.lineSan.length > 0 ? decision.lineSan.join(' ') : 'Starting position'}
                    </span>
                  </div>
                  {biasByPersonalBook &&
                    decision.facedOpponentMoveGames !== undefined &&
                    decision.facedOpponentMoveGames > 0 && (
                      <span
                        data-testid="cyborg-personal-faced-badge"
                        className="rounded bg-violet-500/20 px-2 py-0.5 text-[11px] font-medium text-violet-200 ring-1 ring-violet-400/40"
                      >
                        Faced {decision.facedOpponentMoveGames}× in your games
                      </span>
                    )}
                </div>
                <div className="mt-1 truncate font-mono text-[11px] text-neutral-500">{decision.fen}</div>
              </div>

              {biasByPersonalBook && decision.personalHabit && (
                <div
                  data-testid="habit-replacement-banner"
                  className="rounded-xl bg-amber-950/40 px-3.5 py-2.5 text-xs text-amber-100 ring-1 ring-amber-400/40"
                >
                  {decision.candidates[0] && decision.candidates[0].uci !== decision.personalHabit.uci ? (
                    <div>
                      <span className="font-semibold text-amber-300">Habit Upgrade Detected: </span>
                      Builder recommends{' '}
                      <span className="font-bold text-white">{decision.candidates[0].san}</span>, replacing your
                      existing habit{' '}
                      <span className="font-bold text-amber-200">{decision.personalHabit.san}</span> (
                      {decision.personalHabit.games} games, {(decision.personalHabit.winRate * 100).toFixed(0)}% win /{' '}
                      {(decision.personalHabit.drawRate * 100).toFixed(0)}% draw).
                    </div>
                  ) : (
                    <div>
                      <span className="font-semibold text-emerald-300">Your Personal Habit: </span>
                      You play <span className="font-bold text-white">{decision.personalHabit.san}</span> here (
                      {decision.personalHabit.games} games, {(decision.personalHabit.winRate * 100).toFixed(0)}% win /{' '}
                      {(decision.personalHabit.drawRate * 100).toFixed(0)}% draw).
                    </div>
                  )}
                </div>
              )}

              {decision.candidates.length === 0 ? (
                <div className="rounded-xl bg-amber-950/40 p-3 text-xs text-amber-200 ring-1 ring-amber-400/30">
                  {antiDryForceSharpness
                    ? `No sound non-dry candidate moves passed the Stockfish (${maxEvalDropCp} cp) and Anti-Dry Cliff (${minOpponentCliffCp} cp) gates at this position.`
                    : `No sound candidate moves passed the Stockfish gate (${maxEvalDropCp} cp) at this position.`}
                  <div className="mt-2">
                    <button
                      type="button"
                      onClick={handleSkipDecision}
                      className="rounded-lg bg-amber-500/20 px-3 py-1.5 font-semibold text-amber-100 hover:bg-amber-500/30"
                    >
                      Continue to Next Branch
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {decision.candidates.map((cand, idx) => {
                    const games = cand.gameCount ?? 0;
                    const rawWinRate = cand.winRate ?? 0;
                    const winPct = rawWinRate * 100;
                    // Bayesian smoothed win% with k=300 prior (CONTRACTS.md Section 2.4)
                    const smoothedWinPct =
                      games > 0
                        ? (((rawWinRate * games + 300 * 0.5) / (games + 300)) * 100)
                        : winPct;
                    const drawPct = (cand.drawRate ?? 0) * 100;
                    const decisivenessPct = Math.max(0, 100 - drawPct);
                    const lossPct = Math.max(0, 100 - winPct - drawPct);
                    const pickPct = (decision.pickRates[cand.uci] ?? 0) * 100;
                    const evalText = cand.evalCp !== undefined ? formatCp(cand.evalCp) : '—';
                    const sharpness = decision.sharpnessByUci[cand.uci];
                    const habit = biasByPersonalBook ? decision.personalHabit : null;
                    const replacesHabit = Boolean(habit && habit.uci !== cand.uci);
                    const isCurrentHabit = Boolean(habit && habit.uci === cand.uci);

                    return (
                      <div
                        key={cand.uci}
                        data-testid={`cyborg-candidate-${cand.uci}`}
                        className="flex flex-col gap-2.5 rounded-xl bg-neutral-900 p-3 ring-1 ring-white/10 transition hover:ring-violet-400/60 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0 flex-1 space-y-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-neutral-500">#{idx + 1}</span>
                            <span className="text-base font-bold text-white">{cand.san}</span>
                            <span className="rounded bg-violet-500/20 px-2 py-0.5 text-xs font-semibold text-violet-200 ring-1 ring-violet-400/40">
                              Venom {cand.venomScore !== undefined ? cand.venomScore.toFixed(1) : '—'}
                            </span>
                            <span
                              data-testid={`candidate-games-badge-${cand.uci}`}
                              className="rounded bg-neutral-800 px-2 py-0.5 font-mono text-xs font-medium text-neutral-100 ring-1 ring-white/15"
                            >
                              {games.toLocaleString('en-US')} games · {winPct.toFixed(1)}% Win
                            </span>
                            <span
                              data-testid={`candidate-smoothed-win-${cand.uci}`}
                              title={`Bayesian smoothed win rate (k=300 prior) across ${games.toLocaleString('en-US')} games`}
                              className="rounded bg-teal-500/15 px-2 py-0.5 font-mono text-xs font-medium text-teal-200 ring-1 ring-teal-400/30"
                            >
                              Smoothed {smoothedWinPct.toFixed(1)}%
                            </span>
                            <span
                              data-testid={`candidate-decisiveness-${cand.uci}`}
                              className="rounded bg-cyan-500/15 px-2 py-0.5 font-mono text-xs font-medium text-cyan-200 ring-1 ring-cyan-400/30"
                            >
                              Decisive {decisivenessPct.toFixed(0)}%
                            </span>
                            <span className="rounded bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-200 ring-1 ring-amber-400/30">
                              Pick {pickPct.toFixed(1)}%
                            </span>
                            <span className="rounded bg-emerald-500/15 px-2 py-0.5 font-mono text-xs font-medium text-emerald-200 ring-1 ring-emerald-400/30">
                              Eval {evalText}
                            </span>
                            {sharpness && (
                              <>
                                <span
                                  data-testid={`candidate-sharpness-${cand.uci}`}
                                  className="rounded bg-sky-500/15 px-2 py-0.5 font-mono text-xs font-medium text-sky-200 ring-1 ring-sky-400/30"
                                >
                                  Sharpness {sharpness.sharpnessIndex.toFixed(0)}
                                </span>
                                <span
                                  data-testid={`candidate-cliff-${cand.uci}`}
                                  className="rounded bg-fuchsia-500/15 px-2 py-0.5 font-mono text-xs font-medium text-fuchsia-200 ring-1 ring-fuchsia-400/30"
                                >
                                  Cliff {sharpness.opponentCliffCp} cp
                                </span>
                                {sharpness.isDry && (
                                  <span
                                    data-testid={`candidate-dry-${cand.uci}`}
                                    className="rounded bg-neutral-700/60 px-2 py-0.5 text-xs font-medium text-neutral-300 ring-1 ring-white/15"
                                  >
                                    Dry Line
                                  </span>
                                )}
                              </>
                            )}
                            {replacesHabit && habit && (
                              <span
                                data-testid={`habit-replacement-badge-${cand.uci}`}
                                className="rounded bg-amber-500/20 px-2 py-0.5 text-xs font-semibold text-amber-200 ring-1 ring-amber-400/50"
                              >
                                Replaces habit {habit.san} ({habit.games}g, {(habit.winRate * 100).toFixed(0)}% W)
                              </span>
                            )}
                            {isCurrentHabit && habit && (
                              <span
                                data-testid={`current-habit-badge-${cand.uci}`}
                                className="rounded bg-emerald-500/20 px-2 py-0.5 text-xs font-semibold text-emerald-200 ring-1 ring-emerald-400/50"
                              >
                                Your habit ({habit.games}g, {(habit.winRate * 100).toFixed(0)}% W)
                              </span>
                            )}
                          </div>

                          <div className="space-y-1">
                            <div
                              className="flex h-2 w-full overflow-hidden rounded-full bg-neutral-800"
                              role="img"
                              aria-label={`Win ${winPct.toFixed(0)}%, Draw ${drawPct.toFixed(0)}%, Loss ${lossPct.toFixed(0)}%`}
                            >
                              <div className="bg-emerald-500" style={{ width: `${winPct}%` }} />
                              <div className="bg-neutral-400" style={{ width: `${drawPct}%` }} />
                              <div className="bg-red-500" style={{ width: `${lossPct}%` }} />
                            </div>
                            <div className="flex justify-between text-[11px] text-neutral-400">
                              <span className="text-emerald-300">Win {winPct.toFixed(1)}%</span>
                              <span>Draw {drawPct.toFixed(1)}%</span>
                              <span className="text-red-300">Loss {lossPct.toFixed(1)}%</span>
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:flex-col sm:items-stretch">
                          <button
                            type="button"
                            onClick={() => handleSelectCandidate(cand)}
                            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-violet-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-300 sm:flex-initial"
                          >
                            <GitBranch className="h-3.5 w-3.5" />
                            Choose {cand.san}
                          </button>
                          <button
                            type="button"
                            data-testid={`add-candidate-to-rep-${cand.uci}`}
                            onClick={() => handleAddCandidateDirectly(cand)}
                            className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-emerald-600/20 px-3 py-1.5 text-[11px] font-semibold text-emerald-200 ring-1 ring-emerald-400/40 hover:bg-emerald-600/35 sm:flex-initial"
                          >
                            <Plus className="h-3 w-3" aria-hidden="true" />
                            Add to Repertoire
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
                <button
                  type="button"
                  onClick={handleSkipDecision}
                  className="rounded-lg px-3 py-1.5 text-xs text-neutral-300 ring-1 ring-white/15 hover:bg-white/10"
                >
                  Skip Branch
                </button>
                <button
                  type="button"
                  onClick={handleAutoCrawlRemaining}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600/25 px-3 py-1.5 text-xs font-semibold text-emerald-200 ring-1 ring-emerald-400/50 hover:bg-emerald-600/40"
                >
                  <Play className="h-3.5 w-3.5" />
                  Auto-Crawl Remaining
                </button>
              </div>
            </section>
          )}

          {phase === 'ready' && workingRepertoire && (
            <section
              role="status"
              data-testid="builder-ready-summary"
              className="space-y-3 rounded-2xl bg-emerald-950/40 p-4 ring-1 ring-emerald-400/40"
            >
              <div className="flex items-center gap-2 font-semibold text-emerald-200">
                <Check className="h-4 w-4" />
                Repertoire ready: {workingRepertoire.name}
              </div>
              <div className="grid grid-cols-3 gap-3 text-xs">
                <div className="rounded-lg bg-black/30 p-2.5">
                  <div className="text-neutral-400">Positions</div>
                  <div className="text-lg font-bold text-white" data-testid="summary-node-count">
                    {Object.keys(workingRepertoire.nodes).length}
                  </div>
                </div>
                <div className="rounded-lg bg-black/30 p-2.5">
                  <div className="text-neutral-400">Moves</div>
                  <div className="text-lg font-bold text-white" data-testid="summary-edge-count">
                    {countTotalEdges(workingRepertoire)}
                  </div>
                </div>
                <div className="rounded-lg bg-black/30 p-2.5">
                  <div className="text-neutral-400">Trainable</div>
                  <div className="text-lg font-bold text-white" data-testid="summary-trainable-count">
                    {countTrainableNodes(workingRepertoire)}
                  </div>
                </div>
              </div>

              {biasByPersonalBook && habitReplacements.length > 0 && (
                <div
                  data-testid="ready-habit-replacements"
                  className="space-y-1.5 rounded-xl bg-amber-950/50 p-3 text-xs text-amber-100 ring-1 ring-amber-400/40"
                >
                  <div className="font-semibold text-amber-300">
                    Replaced Personal Habits ({habitReplacements.length})
                  </div>
                  <ul className="space-y-1">
                    {habitReplacements.map((item) => (
                      <li key={item.fen} className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                          Replaces <strong className="text-amber-200">{item.previousHabitSan}</strong> (
                          {item.previousGames}g, {(item.previousWinRate * 100).toFixed(0)}% W) →{' '}
                          <strong className="text-emerald-200">{item.replacementSan}</strong>
                        </span>
                        {item.replacementVenomScore !== undefined && (
                          <span className="font-mono text-[11px] text-violet-200">
                            Venom {item.replacementVenomScore.toFixed(1)}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {discoveredGaps.length > 0 && (
                <div
                  data-testid="ready-discovered-gaps"
                  className="space-y-1.5 rounded-xl bg-sky-950/50 p-3 text-xs text-sky-100 ring-1 ring-sky-400/40"
                >
                  <div className="font-semibold text-sky-300">
                    Filled Uncovered Opponent Gaps ({discoveredGaps.length})
                  </div>
                  <ul className="space-y-1">
                    {discoveredGaps.map((gap) => (
                      <li
                        key={`${gap.opponentNodeFen}-${gap.opponentMoveUci}`}
                        className="flex flex-wrap items-center justify-between gap-2"
                      >
                        <span>
                          After <strong className="font-mono text-white">{gap.moveHistorySan.join(' ')}</strong> (
                          {gap.opponentMoveGames.toLocaleString('en-US')}g, {(gap.opponentPickRate * 100).toFixed(1)}%) →{' '}
                          <strong className="text-emerald-200">
                            {gap.recommendedReply?.san ?? 'Custom'}
                          </strong>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          )}
        </div>

        <footer className="flex flex-col gap-2 border-t border-white/10 bg-neutral-950/60 px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-5 sm:py-3.5">
          {phase === 'idle' ? (
            <>
              <button
                type="button"
                onClick={onClose}
                className="order-2 rounded-lg px-4 py-2 text-xs font-medium text-neutral-300 ring-1 ring-white/15 hover:bg-white/10 sm:order-1"
              >
                Cancel
              </button>
              <div className="order-1 grid grid-cols-2 gap-2 sm:order-2 sm:flex sm:flex-wrap sm:items-center">
                <button
                  type="button"
                  disabled={Boolean(validationError) || isBusy}
                  onClick={handleStartCyborg}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-violet-600/25 px-3 py-2 text-xs font-semibold text-violet-200 ring-1 ring-violet-400/60 hover:bg-violet-600/40 disabled:cursor-not-allowed disabled:opacity-40 sm:px-4"
                >
                  <Bot className="h-4 w-4 shrink-0" />
                  <span>Start Cyborg Mode</span>
                </button>
                <button
                  type="button"
                  disabled={Boolean(validationError) || isBusy}
                  onClick={handleRunAuto}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-40 sm:px-4"
                >
                  <Play className="h-4 w-4 shrink-0" />
                  <span>Auto-Crawl Repertoire</span>
                </button>
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={isBusy}
                onClick={handleResetToConfig}
                className="rounded-lg px-4 py-2 text-xs font-medium text-neutral-300 ring-1 ring-white/15 hover:bg-white/10 disabled:opacity-40"
              >
                Reset Configuration
              </button>
              <button
                type="button"
                disabled={!canSave || isBusy}
                onClick={handleSave}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Check className="h-4 w-4" />
                {existingRepertoire ? 'Merge & Save Repertoire' : 'Save Repertoire'}
              </button>
            </>
          )}
        </footer>
      </section>
    </div>
  );
}

/**
 * Modal / drawer to configure and run the Lichess Opening Explorer Auto-Builder,
 * supporting both Automated Depth Crawling and Interactive Cyborg Mode.
 */
export function AutoBuilderModal(props: AutoBuilderModalProps) {
  if (!props.open) return null;
  const dialogKey = `${props.existingRepertoire?.id ?? 'new'}::${props.initialFen ?? ''}`;
  return <AutoBuilderDialog key={dialogKey} {...props} />;
}

export default AutoBuilderModal;
