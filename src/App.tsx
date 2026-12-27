import { lazy, Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { ReactNode, SetStateAction } from 'react';
import { clsx } from 'clsx';
import {
  BarChart3,
  BookOpen,
  CheckCircle2,
  Clock,
  CloudUpload,
  Database,
  Download,
  FileText,
  Flame,
  FolderCog,
  GitBranch,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Play,
  RefreshCw,
  RotateCcw,
  Settings2,
  Sparkles,
  Swords,
  Upload,
  X,
} from 'lucide-react';
import { DrillArena } from './components/drill';
import { ProgressView } from './components/progress';
import { LichessTokenConfig } from './components/shared/LichessTokenConfig';
import { RepertoireManager } from './components/shared/RepertoireManager';
import type { StudyImportApplyResult } from './components/studyImport';
import { createBlankRepertoire, renameRepertoire, VariationTree } from './components/tree';
import { API_URL_STORAGE_KEY, readStoredApiBaseUrl } from './core/backendProxy';
import { dueNodes } from './core/drillEngine';
import { createStockfishCandidateEvaluator, getSharedPositionEvaluator } from './core/engineEvaluator';
import { findSanPathToFen } from './core/lichessAutoBuilder';
import { getLichessToken, LICHESS_TOKEN_CHANGE_EVENT } from './core/lichessToken';
import { hasOpenSparringGame } from './core/sparring';
import { useInlinePanel } from './hooks/useInlinePanel';
import { getLichessCooldownRemainingMs, LICHESS_RATE_LIMIT_EVENT } from './hooks/useStudyImporter';
import type {
  Color,
  FSRSCardState,
  NormalizedFen,
  PersonalBook,
  Repertoire,
  RepertoireNode,
} from './core/types';
import {
  createBackup,
  db,
  deleteRepertoire,
  ensureSeedRepertoiresLoaded,
  getAllPersonalBooks,
  getAllRepertoires,
  getLastSyncedAt,
  resetSeedRepertoires,
  restoreBackup,
  saveRepertoire,
  syncWithServer,
} from './db';
import { createSeedRepertoires } from './seeds';

// The builder and the personal-games studio are large and only needed on demand: load them lazily so the
// first paint (board + drill) downloads much less, which matters most on mobile.
const AutoBuilderModal = lazy(() =>
  import('./components/builder').then((m) => ({ default: m.AutoBuilderModal })),
);
const PersonalBookStudio = lazy(() =>
  import('./components/personal').then((m) => ({ default: m.PersonalBookStudio })),
);
const OpponentPrep = lazy(() =>
  import('./components/opponent/OpponentPrep').then((m) => ({ default: m.OpponentPrep })),
);
const StudyImportModal = lazy(() =>
  import('./components/studyImport').then((m) => ({ default: m.StudyImportModal })),
);

/** Real Stockfish soundness gate + MultiPV for Auto-Builder candidates (lazy: no worker until first use). */
const builderCandidateEvaluator = createStockfishCandidateEvaluator(getSharedPositionEvaluator());

const DEFAULT_REPERTOIRE_ID = 'seed-smith-morra-gambit';
/** How often "due" counts are brought up to date while nothing else changes. */
const CLOCK_TICK_MS = 15_000;
/** Backups up to this size are shown as text. A text box with more than that locks up the page. */
const MAX_BACKUP_TEXT_BYTES = 2_000_000;

const formatMegabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

interface RepertoireState {
  repertoires: Repertoire[];
  changedAtMs: number;
}

function updateRepertoires(state: RepertoireState, next: SetStateAction<Repertoire[]>): RepertoireState {
  return {
    repertoires: typeof next === 'function' ? next(state.repertoires) : next,
    changedAtMs: Date.now(),
  };
}

/** The backup/server panel, opened from the header. */
function BackupPanel({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const ref = useInlinePanel<HTMLElement>(onClose);
  return (
    <section
      ref={ref}
      aria-label="Server Configuration and JSON Backup"
      data-testid="backup-settings-panel"
      className="mx-auto max-w-[1600px] scroll-mt-32 border-b border-white/10 bg-neutral-900/90 p-4 lg:scroll-mt-16 lg:px-6"
    >
      {children}
    </section>
  );
}

type WorkspaceView = 'drill' | 'personal' | 'progress';
type MobileTab = 'drill' | 'tree' | 'personal' | 'progress' | 'sync';
type SyncState = 'idle' | 'syncing' | 'synced' | 'error';


/**
 * Loads the stored repertoires, then starts the app. Nothing may run before that: a drill session made from
 * the untouched starters would ask for every position, due or not, and saving one of them would overwrite the
 * stored FSRS cards.
 */
export default function App() {
  const [stored, setStored] = useState<Repertoire[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    void ensureSeedRepertoiresLoaded(db)
      .catch(() => []) // No IndexedDB (e.g. some private modes): the app works, but nothing is kept.
      .then((loaded) => {
        if (!cancelled) setStored(loaded.length > 0 ? loaded : createSeedRepertoires());
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!stored) {
    return (
      <div
        role="status"
        data-testid="app-loading"
        className="flex min-h-screen items-center justify-center gap-2 bg-neutral-950 text-sm text-neutral-300"
      >
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Loading your repertoires…
      </div>
    );
  }
  return <Workspace storedRepertoires={stored} />;
}

function Workspace({ storedRepertoires }: { storedRepertoires: Repertoire[] }) {
  const [{ repertoires, changedAtMs }, setRepertoires] = useReducer(updateRepertoires, {
    repertoires: storedRepertoires,
    changedAtMs: 0,
  });
  const repertoiresRef = useRef<Repertoire[]>(repertoires);
  useEffect(() => {
    repertoiresRef.current = repertoires;
  }, [repertoires]);
  const [tickMs, setTickMs] = useState<number>(() => Date.now());
  const [activeRepertoireId, setActiveRepertoireId] = useState<string>(
    () => (storedRepertoires.find((r) => r.id === DEFAULT_REPERTOIRE_ID) ?? storedRepertoires[0]!).id,
  );
  const [selectedTreeFen, setSelectedTreeFen] = useState<NormalizedFen | undefined>(undefined);
  const [customDrillNodes, setCustomDrillNodes] = useState<RepertoireNode[] | undefined>(undefined);
  const [drillSessionKey, setDrillSessionKey] = useState<number>(0);
  /** Position clicked in the tree, shown on the board (each click gets a new token). */
  const [treePreview, setTreePreview] = useState<{ fen: NormalizedFen; token: number } | null>(null);
  const [managerOpen, setManagerOpen] = useState<boolean>(false);

  // Layout & navigation states
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>('drill');
  /** Within "My Games": the user's own games, or preparation against another player. */
  const [gamesPane, setGamesPane] = useState<'mine' | 'opponent'>(() => (hasOpenSparringGame() ? 'opponent' : 'mine'));
  const [treeSidebarOpen, setTreeSidebarOpen] = useState<boolean>(true);
  const [pgnPanelOpen, setPgnPanelOpen] = useState<boolean>(false);
  /** The drill position whose answer the tree has to hide, and the one the user wanted to see anyway. */
  const [recallKey, setRecallKey] = useState<string | null>(null);
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [mobileTab, setMobileTab] = useState<MobileTab>('drill');
  const [builderOpen, setBuilderOpenRaw] = useState<boolean>(false);
  // Mount the (lazy) builder on first open and keep it mounted so its state survives close/reopen.
  const [builderMounted, setBuilderMounted] = useState<boolean>(false);
  const setBuilderOpen = useCallback((open: boolean) => {
    if (open) setBuilderMounted(true);
    setBuilderOpenRaw(open);
  }, []);
  const [studyImportOpen, setStudyImportOpenRaw] = useState<boolean>(false);
  const [studyImportMounted, setStudyImportMounted] = useState<boolean>(false);
  const setStudyImportOpen = useCallback((open: boolean) => {
    if (open) setStudyImportMounted(true);
    setStudyImportOpenRaw(open);
  }, []);
  const [importToast, setImportToast] = useState<StudyImportApplyResult | null>(null);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [hasLichessToken, setHasLichessToken] = useState<boolean>(() => Boolean(getLichessToken()));
  const [rateLimitCooldownSec, setRateLimitCooldownSec] = useState<number>(() =>
    Math.ceil(getLichessCooldownRemainingMs() / 1000),
  );

  useEffect(() => {
    const syncAuth = () => setHasLichessToken(Boolean(getLichessToken()));
    const syncCooldown = () =>
      setRateLimitCooldownSec(Math.ceil(getLichessCooldownRemainingMs() / 1000));
    globalThis.addEventListener?.(LICHESS_TOKEN_CHANGE_EVENT, syncAuth);
    globalThis.addEventListener?.(LICHESS_RATE_LIMIT_EVENT, syncCooldown);
    if (rateLimitCooldownSec <= 0) {
      return () => {
        globalThis.removeEventListener?.(LICHESS_TOKEN_CHANGE_EVENT, syncAuth);
        globalThis.removeEventListener?.(LICHESS_RATE_LIMIT_EVENT, syncCooldown);
      };
    }
    const timer = setInterval(syncCooldown, 1000);
    return () => {
      clearInterval(timer);
      globalThis.removeEventListener?.(LICHESS_TOKEN_CHANGE_EVENT, syncAuth);
      globalThis.removeEventListener?.(LICHESS_RATE_LIMIT_EVENT, syncCooldown);
    };
  }, [rateLimitCooldownSec]);

  // Sync & backup states
  const [apiBaseUrl, setApiBaseUrl] = useState<string>(() => readStoredApiBaseUrl());
  const [syncState, setSyncState] = useState<SyncState>('idle');
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(() => getLastSyncedAt());
  const [backupJsonText, setBackupJsonText] = useState<string>('');
  const [backupStatus, setBackupStatus] = useState<string | null>(null);
  const [confirmResetSeeds, setConfirmResetSeeds] = useState<boolean>(false);

  const [personalBooks, setPersonalBooks] = useState<PersonalBook[]>([]);

  useEffect(() => {
    let cancelled = false;
    void getAllPersonalBooks(db).then((books) => {
      if (!cancelled) setPersonalBooks(books);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!builderOpen && !studyImportOpen) return;
    let cancelled = false;
    void getAllPersonalBooks(db).then((books) => {
      if (!cancelled) setPersonalBooks(books);
    });
    return () => {
      cancelled = true;
    };
  }, [builderOpen, studyImportOpen]);

  // Reset vertical scroll when switching primary views / mobile tabs so top headings aren't hidden under sticky header
  useEffect(() => {
    if (typeof window !== 'undefined' && window.scrollY > 0 && typeof window.scrollTo === 'function') {
      try {
        window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
      } catch {
        // Ignore in jsdom / restricted environments
      }
    }
  }, [workspaceView, mobileTab]);

  const personalBooksByColor = useMemo(() => {
    const whiteBooks = personalBooks.filter((b) => b.color === 'w');
    const blackBooks = personalBooks.filter((b) => b.color === 'b');
    return {
      white: [...whiteBooks].sort((a, b) => b.totalGamesIndexed - a.totalGamesIndexed)[0] ?? null,
      black: [...blackBooks].sort((a, b) => b.totalGamesIndexed - a.totalGamesIndexed)[0] ?? null,
    };
  }, [personalBooks]);

  const activeRepertoire: Repertoire = useMemo(() => {
    const found = repertoires.find((r) => r.id === activeRepertoireId);
    return (found ?? repertoires[0])!;
  }, [repertoires, activeRepertoireId]);

  useEffect(() => {
    const timer = setInterval(() => setTickMs(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  // One clock for every "due" count on screen (header, tree, progress), so that they always agree. A card added
  // just now is due at once, so changes move it as well.
  const clock = useMemo(() => {
    const date = new Date(Math.max(tickMs, changedAtMs));
    return { date, now: () => date };
  }, [tickMs, changedAtMs]);

  const dueCount = useMemo(() => dueNodes(activeRepertoire, clock.date).length, [activeRepertoire, clock]);

  const currentBoardFen = selectedTreeFen ?? activeRepertoire.rootFen;

  const currentBoardSanPath = useMemo(
    () => findSanPathToFen(activeRepertoire, currentBoardFen).map((s) => s.label),
    [activeRepertoire, currentBoardFen],
  );

  /* -------------------------- Repertoire Persistence ------------------------- */

  const handleSelectRepertoire = useCallback((nextId: string) => {
    setActiveRepertoireId(nextId);
    setCustomDrillNodes(undefined);
    setSelectedTreeFen(undefined);
    setTreePreview(null);
    setDrillSessionKey((k) => k + 1);
  }, []);

  const handleTreeSelect = useCallback((fen: NormalizedFen) => {
    setSelectedTreeFen(fen);
    setTreePreview((prev) => ({ fen, token: (prev?.token ?? 0) + 1 }));
  }, []);

  /** Save an edit made on the board, or a new repertoire, without restarting the drill session or leaving the view. */
  const handleRepertoireEdit = useCallback((updatedRep: Repertoire) => {
    void saveRepertoire(updatedRep, db);
    setRepertoires((prev) =>
      prev.some((r) => r.id === updatedRep.id)
        ? prev.map((r) => (r.id === updatedRep.id ? updatedRep : r))
        : [...prev, updatedRep],
    );
  }, []);

  const handleCreateRepertoire = useCallback((name: string, color: Color) => {
    const rep = createBlankRepertoire(name, color);
    void saveRepertoire(rep, db);
    setRepertoires((prev) => [...prev, rep]);
    setActiveRepertoireId(rep.id);
    setCustomDrillNodes(undefined);
    setSelectedTreeFen(undefined);
    setTreePreview(null);
    setDrillSessionKey((k) => k + 1);
    setManagerOpen(false);
    setWorkspaceView('drill');
    setMobileTab('drill');
  }, []);

  const handleRenameActive = useCallback(
    (name: string) => {
      const current = repertoires.find((r) => r.id === activeRepertoireId);
      if (!current) return;
      const renamed = renameRepertoire(current, name);
      if (renamed === current) return;
      void saveRepertoire(renamed, db);
      setRepertoires((prev) => prev.map((r) => (r.id === renamed.id ? renamed : r)));
    },
    [repertoires, activeRepertoireId],
  );

  const handleDeleteActive = useCallback(async () => {
    if (repertoires.length <= 1) return;
    const doomedId = activeRepertoireId;
    await deleteRepertoire(doomedId, db);
    const remaining = repertoires.filter((r) => r.id !== doomedId);
    setRepertoires(remaining);
    const preferred = remaining.find((r) => r.id === DEFAULT_REPERTOIRE_ID) ?? remaining[0]!;
    setActiveRepertoireId(preferred.id);
    setCustomDrillNodes(undefined);
    setSelectedTreeFen(undefined);
    setTreePreview(null);
    setDrillSessionKey((k) => k + 1);
    setManagerOpen(false);
  }, [repertoires, activeRepertoireId]);

  const handleCardUpdate = useCallback(
    (card: FSRSCardState) => {
      const targetRepId = card.repertoireId || activeRepertoireId;
      const currentRep = repertoiresRef.current.find((r) => r.id === targetRepId);
      const existingNode = currentRep?.nodes[card.nodeFen];
      if (!currentRep || !existingNode) return;
      const normalizedCard: FSRSCardState = { ...card, repertoireId: targetRepId };
      const updatedRep: Repertoire = {
        ...currentRep,
        updatedAt: Math.max(normalizedCard.lastReviewMs, currentRep.updatedAt),
        nodes: {
          ...currentRep.nodes,
          [normalizedCard.nodeFen]: {
            ...existingNode,
            card: normalizedCard,
          },
        },
      };
      repertoiresRef.current = repertoiresRef.current.map((r) => (r.id === targetRepId ? updatedRep : r));
      setRepertoires((prev) =>
        prev.map((rep) => {
          if (rep.id !== targetRepId) return rep;
          const node = rep.nodes[normalizedCard.nodeFen];
          if (!node) return rep;
          return {
            ...rep,
            updatedAt: Math.max(normalizedCard.lastReviewMs, rep.updatedAt),
            nodes: {
              ...rep.nodes,
              [normalizedCard.nodeFen]: {
                ...node,
                card: normalizedCard,
              },
            },
          };
        }),
      );
      void saveRepertoire(updatedRep, db);
    },
    [activeRepertoireId],
  );

  const handleRepertoireChange = useCallback((updatedRep: Repertoire) => {
    void saveRepertoire(updatedRep, db);
    setRepertoires((prev) => {
      const exists = prev.some((r) => r.id === updatedRep.id);
      if (exists) {
        return prev.map((r) => (r.id === updatedRep.id ? updatedRep : r));
      }
      return [...prev, updatedRep];
    });
    setActiveRepertoireId(updatedRep.id);
    setCustomDrillNodes(undefined);
    setDrillSessionKey((k) => k + 1);
  }, []);

  const handleBuilderComplete = useCallback((builtRep: Repertoire) => {
    void saveRepertoire(builtRep, db);
    setRepertoires((prev) => {
      const exists = prev.some((r) => r.id === builtRep.id);
      if (exists) {
        return prev.map((r) => (r.id === builtRep.id ? builtRep : r));
      }
      return [...prev, builtRep];
    });
    setActiveRepertoireId(builtRep.id);
    setCustomDrillNodes(undefined);
    setTreePreview(null);
    setDrillSessionKey((k) => k + 1);
    setBuilderOpenRaw(false);
  }, []);

  const handleStudyImportComplete = useCallback(
    (result: StudyImportApplyResult, action: 'drill-new' | 'explore' | 'close') => {
      const updatedRep = result.repertoire;
      void saveRepertoire(updatedRep, db);
      setRepertoires((prev) => {
        const exists = prev.some((r) => r.id === updatedRep.id);
        return exists
          ? prev.map((r) => (r.id === updatedRep.id ? updatedRep : r))
          : [...prev, updatedRep];
      });
      setActiveRepertoireId(updatedRep.id);
      setImportToast(result);

      if (action === 'drill-new') {
        setStudyImportOpenRaw(false);
        setTreePreview(null);
        setCustomDrillNodes(
          result.newlyAddedTrainableNodes.length > 0 ? result.newlyAddedTrainableNodes : undefined,
        );
        setDrillSessionKey((k) => k + 1);
        setWorkspaceView('drill');
        setMobileTab('drill');
      } else if (action === 'explore') {
        setStudyImportOpenRaw(false);
        setCustomDrillNodes(undefined);
        setWorkspaceView('drill');
        setMobileTab('tree');
        setTreeSidebarOpen(true);
      }
    },
    [],
  );

  /** Drill one position from the Progress view (switching repertoire if needed). */
  const handleDrillPosition = useCallback(
    (repertoireId: string, fen: NormalizedFen) => {
      const node = repertoires.find((r) => r.id === repertoireId)?.nodes[fen];
      if (!node) return;
      setActiveRepertoireId(repertoireId);
      setSelectedTreeFen(fen);
      setTreePreview(null);
      setCustomDrillNodes([node]);
      setDrillSessionKey((k) => k + 1);
      setWorkspaceView('drill');
      setMobileTab('drill');
    },
    [repertoires],
  );

  /** Show a position from the Progress view on the board (Sandbox preview). */
  const handleShowPosition = useCallback(
    (repertoireId: string, fen: NormalizedFen) => {
      if (repertoireId !== activeRepertoireId) {
        setActiveRepertoireId(repertoireId);
        setCustomDrillNodes(undefined);
        setDrillSessionKey((k) => k + 1);
      }
      setSelectedTreeFen(fen);
      setTreePreview((prev) => ({ fen, token: (prev?.token ?? 0) + 1 }));
      setWorkspaceView('drill');
      setMobileTab('drill');
    },
    [activeRepertoireId],
  );

  const handleDrillSubtree = useCallback((nodes: RepertoireNode[], startFen: NormalizedFen) => {
    setSelectedTreeFen(startFen);
    setTreePreview(null);
    setCustomDrillNodes(nodes);
    setDrillSessionKey((k) => k + 1);
    setWorkspaceView('drill');
    setMobileTab('drill');
  }, []);

  const handleInjectAndDrill = useCallback(
    async (
      updatedRep: Repertoire,
      drillNodes: RepertoireNode[],
      focusFen: NormalizedFen,
    ) => {
      await saveRepertoire(updatedRep, db);
      setRepertoires((prev) => {
        const exists = prev.some((r) => r.id === updatedRep.id);
        return exists
          ? prev.map((r) => (r.id === updatedRep.id ? updatedRep : r))
          : [...prev, updatedRep];
      });
      setActiveRepertoireId(updatedRep.id);
      setSelectedTreeFen(focusFen);
      setTreePreview(null);
      setCustomDrillNodes(drillNodes);
      setDrillSessionKey((k) => k + 1);
      setWorkspaceView('drill');
      setMobileTab('drill');
    },
    [],
  );

  const handleResetDrillQueue = useCallback(() => {
    setCustomDrillNodes(undefined);
    setTreePreview(null);
    setDrillSessionKey((k) => k + 1);
    setWorkspaceView('drill');
  }, []);

  const handleResetSeedRepertoires = useCallback(async () => {
    setConfirmResetSeeds(false);
    try {
      const updated = await resetSeedRepertoires(db);
      setRepertoires(updated);
      setCustomDrillNodes(undefined);
      setSelectedTreeFen(undefined);
      setTreePreview(null);
      setDrillSessionKey((k) => k + 1);
      setBackupStatus('Reset starter seed repertoires to latest theory.');
    } catch (err) {
      setBackupStatus(err instanceof Error ? err.message : 'Failed to reset seed repertoires');
    }
  }, []);

  /* ------------------------------- Sync & Backup ------------------------------ */

  const handleApiUrlChange = (nextUrl: string) => {
    setApiBaseUrl(nextUrl);
    try {
      globalThis.localStorage?.setItem(API_URL_STORAGE_KEY, nextUrl);
    } catch {
      // Ignore storage errors
    }
  };

  const handleSync = useCallback(async () => {
    setSyncState('syncing');
    setSyncMessage(null);
    try {
      // Every edit is saved when it happens. Saving this component's copy again here could undo a review
      // made since the button was pressed.
      await ensureSeedRepertoiresLoaded(db);
      const merged = await syncWithServer(apiBaseUrl, { database: db });
      // Every repertoire was deleted somewhere: start again from the starters rather than an empty app.
      const synced =
        merged.repertoires.length > 0 ? merged.repertoires : await resetSeedRepertoires(db);
      setRepertoires(synced);
      if (!synced.some((r) => r.id === activeRepertoireId)) {
        // The open repertoire was deleted on another device.
        const preferred = synced.find((r) => r.id === DEFAULT_REPERTOIRE_ID) ?? synced[0]!;
        setActiveRepertoireId(preferred.id);
        setCustomDrillNodes(undefined);
        setSelectedTreeFen(undefined);
        setTreePreview(null);
        setDrillSessionKey((k) => k + 1);
      }
      if (merged.personalBooks) {
        setPersonalBooks(merged.personalBooks);
      }
      setLastSyncedAt(merged.syncedAt);
      setSyncState('synced');
      setSyncMessage(`Synced ${merged.repertoires.length} repertoires`);
    } catch (err) {
      setSyncState('error');
      setSyncMessage(err instanceof Error ? err.message : 'Sync failed');
    }
  }, [apiBaseUrl, activeRepertoireId]);

  const handleExportBackup = async () => {
    setBackupStatus('Creating backup…');
    try {
      const backup = await createBackup();
      if (backup.size > MAX_BACKUP_TEXT_BYTES) {
        setBackupStatus(
          `The backup is ${formatMegabytes(backup.size)}, too much to show as text. Use "Download .json" instead.`,
        );
        return;
      }
      setBackupJsonText(await backup.text());
      setBackupStatus('Exported local repertoires to JSON.');
    } catch (err) {
      setBackupStatus(err instanceof Error ? err.message : 'Failed to export backup');
    }
  };

  const handleDownloadBackupFile = async () => {
    setBackupStatus('Creating backup…');
    try {
      const backup = await createBackup();
      const url = URL.createObjectURL(backup);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'venomrep-backup.json';
      a.click();
      URL.revokeObjectURL(url);
      setBackupStatus(`Downloaded venomrep-backup.json (${formatMegabytes(backup.size)})`);
    } catch (err) {
      setBackupStatus(err instanceof Error ? err.message : 'Download failed');
    }
  };

  const handleImportBackup = async (source: Blob) => {
    setBackupStatus('Restoring backup…');
    try {
      const restored = await restoreBackup(source);
      if (restored.length > 0) {
        // Restoring adds to what is stored: repertoires that aren't in the backup are still there.
        setRepertoires(await getAllRepertoires(db));
        setPersonalBooks(await getAllPersonalBooks(db));
        setActiveRepertoireId(restored[0]!);
        setCustomDrillNodes(undefined);
        setTreePreview(null);
        setDrillSessionKey((k) => k + 1);
      }
      setBackupStatus(`Restored ${restored.length} repertoire(s) into IndexedDB.`);
    } catch (err) {
      setBackupStatus(err instanceof Error ? err.message : 'Invalid backup JSON');
    }
  };

  const handleRecallChange = useCallback((key: string | null) => {
    setRecallKey(key);
    if (key === null) setRevealedKey(null);
  }, []);

  const pgnVisible = workspaceView === 'drill' && treeSidebarOpen && pgnPanelOpen;
  /** Desktop toolbar button: shows the tree with its PGN panel, or closes the panel again. */
  const toggleTreeAndPgn = () => {
    setWorkspaceView('drill');
    if (mobileTab === 'personal' || mobileTab === 'progress') setMobileTab('drill');
    setTreeSidebarOpen(true);
    setPgnPanelOpen(!pgnVisible);
  };

  return (
    <div
      className={clsx(
        'min-h-screen bg-neutral-950 text-neutral-100',
        // Shift mobile ActionBar & open MoveDiffDrawer above the 3.5rem mobile bottom navigation bar
        'max-lg:[&_nav[data-testid="action-bar"]]:bottom-14',
      )}
    >
      {/* Top Navigation Header */}
      <header className="sticky top-0 z-30 border-b border-white/10 bg-neutral-900/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1600px] flex-col gap-1.5 px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between lg:px-6">
          {/* Brand + Repertoire Selector + Due Badge */}
          <div className="flex min-w-0 items-center justify-between gap-2 sm:justify-start sm:gap-3">
            <div className="flex shrink-0 items-center gap-1.5">
              <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-violet-600/25 ring-1 ring-violet-400/50 sm:h-8 sm:w-8">
                <Flame className="h-4 w-4 text-violet-300" aria-hidden="true" />
              </div>
              <span className="text-sm font-bold tracking-tight text-white sm:text-base">VenomRep</span>
            </div>

            <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5 sm:flex-initial sm:justify-start sm:gap-2">
              <select
                aria-label="Select Repertoire"
                data-testid="repertoire-selector"
                value={activeRepertoire.id}
                onChange={(e) => {
                  handleSelectRepertoire(e.target.value);
                  // Otherwise the arrow keys would keep changing the repertoire instead of stepping on the board.
                  e.target.blur();
                }}
                className="min-w-0 max-w-[160px] truncate rounded-lg bg-neutral-950 px-2 py-1 text-xs font-medium text-neutral-100 ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-violet-400 sm:max-w-xs sm:px-3 sm:py-1.5 sm:text-sm"
              >
                {repertoires.map((rep) => (
                  <option key={rep.id} value={rep.id}>
                    {rep.name} ({rep.color === 'w' ? 'White' : 'Black'})
                  </option>
                ))}
              </select>

              <button
                type="button"
                data-testid="manage-repertoires-btn"
                aria-label="Manage Repertoires"
                aria-expanded={managerOpen}
                title="New, rename, delete"
                onClick={() => setManagerOpen((v) => !v)}
                className={clsx(
                  'inline-flex shrink-0 items-center rounded-lg p-1.5 ring-1 transition',
                  managerOpen
                    ? 'bg-violet-600/30 text-violet-100 ring-violet-400/50'
                    : 'bg-white/5 text-neutral-300 ring-white/10 hover:bg-white/10 hover:text-white',
                )}
              >
                <FolderCog className="h-3.5 w-3.5 sm:h-4 sm:w-4" aria-hidden="true" />
              </button>

              <span
                data-testid="due-cards-badge"
                aria-label={`Due cards: ${dueCount}`}
                className={clsx(
                  'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 sm:px-2.5 sm:py-1 sm:text-xs',
                  dueCount > 0
                    ? 'bg-amber-500/20 text-amber-200 ring-amber-400/40'
                    : 'bg-emerald-500/15 text-emerald-200 ring-emerald-400/30',
                )}
              >
                <span>Due: {dueCount}</span>
              </span>
            </div>
          </div>

          {/* Action Buttons: Workspace Tabs, Study Import, Venom Builder, Tree/PGN, 1-Click Sync, Settings, Tree Toggle */}
          <div className="flex flex-wrap items-center justify-between gap-1.5 sm:justify-end sm:gap-2">
            <div
              role="tablist"
              aria-label="Primary workspace tabs"
              className="hidden items-center rounded-lg bg-neutral-950 p-0.5 ring-1 ring-white/10 lg:inline-flex"
            >
              <button
                type="button"
                role="tab"
                data-testid="drill-workspace-tab"
                aria-selected={workspaceView === 'drill'}
                onClick={() => {
                  setWorkspaceView('drill');
                  if (mobileTab === 'personal' || mobileTab === 'progress') setMobileTab('drill');
                }}
                className={clsx(
                  'inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition',
                  workspaceView === 'drill'
                    ? 'bg-white/10 text-white'
                    : 'text-neutral-400 hover:text-neutral-200',
                )}
              >
                <Swords className="h-3.5 w-3.5 text-violet-300" aria-hidden="true" />
                <span>Drill Arena</span>
              </button>

              <button
                type="button"
                role="tab"
                data-testid="my-games-leaks-tab"
                aria-selected={workspaceView === 'personal'}
                onClick={() => {
                  setWorkspaceView('personal');
                  setMobileTab('personal');
                }}
                className={clsx(
                  'inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition',
                  workspaceView === 'personal'
                    ? 'bg-amber-500/20 text-amber-200 ring-1 ring-amber-400/40'
                    : 'text-neutral-300 hover:text-white',
                )}
              >
                <Flame className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
                <span>My Games &amp; Leaks</span>
              </button>

              <button
                type="button"
                role="tab"
                data-testid="progress-tab"
                aria-selected={workspaceView === 'progress'}
                onClick={() => {
                  setWorkspaceView('progress');
                  setMobileTab('progress');
                }}
                className={clsx(
                  'inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition',
                  workspaceView === 'progress'
                    ? 'bg-white/10 text-white'
                    : 'text-neutral-400 hover:text-neutral-200',
                )}
              >
                <BarChart3 className="h-3.5 w-3.5 text-violet-300" aria-hidden="true" />
                <span>Progress</span>
              </button>
            </div>

            <button
              type="button"
              data-testid="study-import-btn"
              onClick={() => setStudyImportOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600/25 px-2.5 py-1.5 text-xs font-semibold text-emerald-100 ring-1 ring-emerald-400/45 transition hover:bg-emerald-600/35 focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-300"
            >
              <BookOpen className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
              <span>Import Study</span>
            </button>

            <button
              type="button"
              data-testid="auto-builder-btn"
              onClick={() => setBuilderOpen(true)}
              className="hidden lg:inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-2.5 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-violet-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-300 sm:px-3"
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Venom Builder</span>
            </button>

            <button
              type="button"
              data-testid="tree-view-btn"
              aria-pressed={pgnVisible}
              onClick={toggleTreeAndPgn}
              className={clsx(
                'hidden items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium ring-1 transition lg:inline-flex',
                pgnVisible
                  ? 'bg-violet-600/30 text-violet-100 ring-violet-400/50'
                  : 'bg-white/5 text-neutral-200 ring-white/10 hover:bg-white/10',
              )}
            >
              <FileText className="h-3.5 w-3.5 text-violet-300" aria-hidden="true" />
              <span className="hidden sm:inline">Variation Tree &amp; PGN</span>
              <span className="sm:hidden">PGN</span>
            </button>

            <button
              type="button"
              data-testid="sync-btn"
              disabled={syncState === 'syncing'}
              onClick={() => void handleSync()}
              className={clsx(
                'hidden items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold ring-1 transition lg:inline-flex',
                syncState === 'synced'
                  ? 'bg-emerald-600/25 text-emerald-100 ring-emerald-400/50 hover:bg-emerald-600/35'
                  : syncState === 'error'
                    ? 'bg-red-600/25 text-red-100 ring-red-400/50 hover:bg-red-600/35'
                    : 'bg-sky-600/25 text-sky-100 ring-sky-400/50 hover:bg-sky-600/35',
                syncState === 'syncing' && 'cursor-wait opacity-70',
              )}
            >
              {syncState === 'syncing' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : syncState === 'synced' ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
              ) : (
                <CloudUpload className="h-3.5 w-3.5 text-sky-300" aria-hidden="true" />
              )}
              <span>Sync</span>
            </button>

            <button
              type="button"
              data-testid="backup-settings-btn"
              aria-label="Backup and Server Settings"
              aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen((v) => !v)}
              className="relative inline-flex items-center gap-1 rounded-lg bg-white/5 p-1.5 text-xs text-neutral-300 ring-1 ring-white/10 hover:bg-white/10 hover:text-white"
              title={
                hasLichessToken
                  ? 'Settings (Lichess Authenticated)'
                  : 'Settings (Lichess Token Missing — 401 Risk)'
              }
            >
              <Settings2 className="h-4 w-4" aria-hidden="true" />
              <span
                aria-hidden="true"
                className={clsx(
                  'absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-neutral-900',
                  rateLimitCooldownSec > 0
                    ? 'bg-red-500 animate-pulse'
                    : hasLichessToken
                      ? 'bg-emerald-400'
                      : 'bg-amber-400',
                )}
              />
            </button>

            <button
              type="button"
              onClick={() => setTreeSidebarOpen((v) => !v)}
              aria-label={treeSidebarOpen ? 'Collapse tree sidebar' : 'Expand tree sidebar'}
              className="hidden items-center gap-1 rounded-lg bg-white/5 px-2.5 py-1.5 text-xs text-neutral-300 ring-1 ring-white/10 hover:bg-white/10 lg:inline-flex"
            >
              {treeSidebarOpen ? (
                <PanelRightClose className="h-4 w-4" />
              ) : (
                <PanelRightOpen className="h-4 w-4" />
              )}
            </button>
          </div>
        </div>

        {/* Global 429 Cooldown / Sync Status / Custom Subtree Drill Banner */}
        {(rateLimitCooldownSec > 0 || syncMessage || customDrillNodes) && (
          <div className="border-t border-white/5 bg-neutral-950/80 px-3 py-1.5 text-xs lg:px-6">
            <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-2">
              {rateLimitCooldownSec > 0 && (
                <div
                  role="status"
                  data-testid="header-429-cooldown-banner"
                  className="flex items-center gap-1.5 font-medium text-amber-200"
                >
                  <Clock className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
                  <span>
                    Lichess API 429 cooldown: <strong className="font-mono">{rateLimitCooldownSec}s</strong> remaining
                  </span>
                </div>
              )}

              {syncMessage && (
                <div
                  role="status"
                  data-testid="sync-status-banner"
                  className={clsx(
                    'flex items-center gap-1.5 font-medium',
                    syncState === 'error' ? 'text-red-300' : 'text-emerald-300',
                  )}
                >
                  <span>{syncMessage}</span>
                </div>
              )}

              {customDrillNodes && (
                <div className="flex items-center gap-2 text-violet-200">
                  <span>Drilling selected subtree ({customDrillNodes.length} positions)</span>
                  <button
                    type="button"
                    onClick={handleResetDrillQueue}
                    className="inline-flex items-center gap-1 rounded bg-white/10 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-white/20"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Full Due Queue
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </header>

      {managerOpen && (
        <RepertoireManager
          active={activeRepertoire}
          repertoireCount={repertoires.length}
          onCreate={handleCreateRepertoire}
          onRename={handleRenameActive}
          onDelete={() => void handleDeleteActive()}
          onClose={() => setManagerOpen(false)}
        />
      )}

      {/* Server Config & JSON Backup Drawer / Panel */}
      {(settingsOpen || mobileTab === 'sync') && (
        <BackupPanel
          onClose={() => {
            setSettingsOpen(false);
            setConfirmResetSeeds(false);
            if (mobileTab === 'sync') setMobileTab('drill');
          }}
        >
          <div className="flex items-center justify-between pb-3">
            <div className="flex items-center gap-2">
              <Database className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-semibold">FastAPI Cloud Sync &amp; Offline JSON Backup</h2>
              {lastSyncedAt && (
                <span className="text-xs text-neutral-400" data-testid="last-synced-at">
                  Last synced: {new Date(lastSyncedAt).toLocaleTimeString()}
                </span>
              )}
            </div>
            <button
              type="button"
              aria-label="Close Backup Panel"
              onClick={() => {
                setSettingsOpen(false);
                setConfirmResetSeeds(false);
                if (mobileTab === 'sync') setMobileTab('drill');
              }}
              className="rounded-lg p-1 text-neutral-400 hover:bg-white/10 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            {/* FastAPI Endpoint Config */}
            <div className="space-y-2 rounded-xl bg-neutral-950 p-3.5 ring-1 ring-white/10">
              <label className="block text-xs font-medium text-neutral-300">
                FastAPI Backend Base URL (leave empty for same-origin <code>/api/sync</code>)
                <input
                  type="text"
                  value={apiBaseUrl}
                  onChange={(e) => handleApiUrlChange(e.target.value)}
                  placeholder="http://localhost:8000"
                  aria-label="FastAPI Backend URL"
                  className="mt-1 w-full rounded-lg bg-neutral-900 px-3 py-1.5 font-mono text-xs text-neutral-100 ring-1 ring-white/15"
                />
              </label>
              <div className="flex items-center justify-between pt-1">
                <span className="text-[11px] text-neutral-400">
                  1-click CRDT merge via <code>POST /api/sync</code>
                </span>
                <button
                  type="button"
                  onClick={() => void handleSync()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-500"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Merge with Server
                </button>
              </div>
            </div>

            {/* Lichess API Token Config */}
            <LichessTokenConfig />

            {/* Offline JSON Backup Export / Import */}
            <div className="space-y-2 rounded-xl bg-neutral-950 p-3.5 ring-1 ring-white/10">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-neutral-300">JSON Backup Export / Restore</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {confirmResetSeeds ? (
                    <span
                      data-testid="reset-seed-confirm-bar"
                      className="inline-flex flex-wrap items-center gap-1.5 rounded-md bg-red-950/70 px-2 py-1 text-xs text-red-100 ring-1 ring-red-400/50"
                    >
                      <span>Wipe starter edits &amp; FSRS history?</span>
                      <button
                        type="button"
                        data-testid="confirm-reset-seed-repertoires-btn"
                        onClick={() => void handleResetSeedRepertoires()}
                        className="rounded bg-red-600 px-2 py-0.5 text-xs font-semibold text-white hover:bg-red-500"
                      >
                        Confirm Reset
                      </button>
                      <button
                        type="button"
                        data-testid="cancel-reset-seed-repertoires-btn"
                        onClick={() => setConfirmResetSeeds(false)}
                        className="rounded bg-white/10 px-2 py-0.5 text-xs text-neutral-200 hover:bg-white/20"
                      >
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-testid="reset-seed-repertoires-btn"
                      onClick={() => setConfirmResetSeeds(true)}
                      className="inline-flex items-center gap-1 rounded-md bg-amber-600/25 px-2.5 py-1 text-xs font-medium text-amber-100 ring-1 ring-amber-400/40 hover:bg-amber-600/35"
                    >
                      <RotateCcw className="h-3 w-3" />
                      Reset Seed Repertoires
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleExportBackup()}
                    className="inline-flex items-center gap-1 rounded-md bg-white/10 px-2.5 py-1 text-xs hover:bg-white/20"
                  >
                    <Download className="h-3 w-3" />
                    Generate JSON
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDownloadBackupFile()}
                    className="inline-flex items-center gap-1 rounded-md bg-white/10 px-2.5 py-1 text-xs hover:bg-white/20"
                  >
                    <Download className="h-3 w-3" />
                    Download .json
                  </button>
                  <label className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-semibold text-white focus-within:outline focus-within:outline-2 focus-within:outline-emerald-300 hover:bg-emerald-500 lg:min-h-0">
                    <Upload className="h-3 w-3" aria-hidden="true" />
                    Restore from file
                    <input
                      type="file"
                      accept=".json,application/json"
                      data-testid="backup-file-input"
                      className="sr-only"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        if (file) void handleImportBackup(file);
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    disabled={!backupJsonText.trim()}
                    onClick={() => void handleImportBackup(new Blob([backupJsonText]))}
                    className="inline-flex items-center gap-1 rounded-md bg-emerald-600/25 px-2.5 py-1 text-xs font-semibold text-emerald-100 ring-1 ring-emerald-400/45 hover:bg-emerald-600/35 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Upload className="h-3 w-3" />
                    Restore JSON
                  </button>
                </div>
              </div>
              <textarea
                rows={3}
                value={backupJsonText}
                onChange={(e) => setBackupJsonText(e.target.value)}
                placeholder="Paste exported VenomRep backup JSON here to restore…"
                aria-label="Backup JSON"
                className="w-full rounded-lg bg-neutral-900 p-2 font-mono text-xs text-neutral-200 ring-1 ring-white/15"
              />
              {backupStatus && (
                <p className="text-xs text-emerald-300" data-testid="backup-status">
                  {backupStatus}
                </p>
              )}
            </div>
          </div>
        </BackupPanel>
      )}

      {/* Main Split-Pane Workspace (Desktop: DrillArena | VariationTree or PersonalBookStudio, Mobile: Tabbed) */}
      <main className="mx-auto flex max-w-[1600px] flex-col gap-4 pb-32 lg:flex-row lg:items-start lg:gap-4 lg:px-5 lg:py-4 lg:pb-8">
        {workspaceView === 'progress' || mobileTab === 'progress' ? (
          <div className="min-w-0 flex-1 pt-3 lg:pt-0">
            <ProgressView
              repertoires={repertoires}
              activeRepertoireId={activeRepertoire.id}
              onDrillPosition={handleDrillPosition}
              onShowPosition={handleShowPosition}
              now={clock.now}
            />
          </div>
        ) : workspaceView === 'personal' || mobileTab === 'personal' ? (
          <div className="min-w-0 flex-1">
            <Suspense
              fallback={
                <div
                  role="status"
                  className="flex items-center justify-center gap-2 rounded-2xl bg-neutral-900 p-10 text-sm text-neutral-300 ring-1 ring-white/10"
                >
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  Loading My Games &amp; Leaks…
                </div>
              }
            >
              <div className="mb-3 flex gap-1 px-3 pt-3 lg:px-0 lg:pt-0" role="group" aria-label="Whose games">
                {(['mine', 'opponent'] as const).map((pane) => (
                  <button
                    key={pane}
                    type="button"
                    data-testid={`games-pane-${pane}`}
                    aria-pressed={gamesPane === pane}
                    onClick={() => setGamesPane(pane)}
                    className={clsx(
                      'rounded-lg px-3 py-1.5 text-xs font-medium transition',
                      gamesPane === pane
                        ? 'bg-amber-500/20 text-amber-200 ring-1 ring-amber-400/40'
                        : 'text-neutral-400 hover:text-neutral-200',
                    )}
                  >
                    {pane === 'mine' ? 'My games' : 'Prepare against a player'}
                  </button>
                ))}
              </div>
              {gamesPane === 'opponent' ? (
                <OpponentPrep
                  repertoires={repertoires}
                  onInjectAndDrill={handleInjectAndDrill}
                  onSaveRepertoire={handleRepertoireEdit}
                />
              ) : (
                <PersonalBookStudio
                  activeRepertoire={activeRepertoire}
                  repertoires={repertoires}
                  onInjectAndDrill={handleInjectAndDrill}
                />
              )}
            </Suspense>
          </div>
        ) : (
          <>
            {/* Left/Primary Pane: DrillArena */}
            <div
              className={clsx(
                'min-w-0 flex-1',
                mobileTab === 'drill' ? 'block' : 'hidden lg:block',
              )}
            >
              <DrillArena
                key={`${activeRepertoire.id}-${drillSessionKey}`}
                repertoire={activeRepertoire}
                nodes={customDrillNodes}
                onCardUpdate={handleCardUpdate}
                onBoardFenChange={setSelectedTreeFen}
                previewRequest={treePreview}
                onRepertoireEdit={handleRepertoireEdit}
                onRecallChange={handleRecallChange}
              />
            </div>

            {/* Right/Collapsible Sidebar: VariationTree & PGN Import/Export */}
            <aside
              aria-label="Repertoire Tree Sidebar"
              className={clsx(
                'w-full px-3 lg:w-[370px] lg:shrink-0 lg:px-0 xl:w-[410px]',
                mobileTab === 'tree' ? 'block pt-3' : 'hidden',
                treeSidebarOpen ? 'lg:block' : 'lg:hidden',
              )}
            >
              <VariationTree
                repertoire={activeRepertoire}
                selectedFen={selectedTreeFen}
                onSelectNode={handleTreeSelect}
                onDrillSubtree={handleDrillSubtree}
                onRepertoireChange={handleRepertoireChange}
                concealed={recallKey !== null && recallKey !== revealedKey}
                onReveal={() => setRevealedKey(recallKey)}
                pgnOpen={pgnPanelOpen}
                onPgnOpenChange={setPgnPanelOpen}
                now={clock.now}
              />
            </aside>
          </>
        )}
      </main>

      {/* Mobile Bottom Tab Navigation (Drill | Tree | Leaks | Progress | Builder | Sync) */}
      <nav
        role="tablist"
        aria-label="Mobile workspace navigation"
        data-testid="mobile-tab-bar"
        className="fixed inset-x-0 bottom-0 z-30 grid h-14 grid-cols-6 border-t border-white/10 bg-neutral-950/95 px-2 backdrop-blur lg:hidden"
      >
        <button
          type="button"
          role="tab"
          aria-selected={mobileTab === 'drill' && workspaceView === 'drill'}
          onClick={() => {
            setWorkspaceView('drill');
            setMobileTab('drill');
          }}
          className={clsx(
            'flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition',
            mobileTab === 'drill' && workspaceView === 'drill'
              ? 'text-violet-300'
              : 'text-neutral-400 hover:text-neutral-200',
          )}
        >
          <Swords className="h-4 w-4" aria-hidden="true" />
          <span>Drill</span>
        </button>

        <button
          type="button"
          role="tab"
          data-testid="variation-tree-tab"
          aria-label="Variation Tree"
          aria-selected={mobileTab === 'tree' && workspaceView === 'drill'}
          onClick={() => {
            setWorkspaceView('drill');
            setMobileTab('tree');
            setTreeSidebarOpen(true);
          }}
          className={clsx(
            'flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition',
            mobileTab === 'tree' && workspaceView === 'drill'
              ? 'text-violet-300'
              : 'text-neutral-400 hover:text-neutral-200',
          )}
        >
          <GitBranch className="h-4 w-4" aria-hidden="true" />
          <span>Tree</span>
        </button>

        <button
          type="button"
          role="tab"
          data-testid="mobile-personal-tab"
          aria-label="My Games & Leaks"
          aria-selected={workspaceView === 'personal' || mobileTab === 'personal'}
          onClick={() => {
            setWorkspaceView('personal');
            setMobileTab('personal');
          }}
          className={clsx(
            'flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition',
            workspaceView === 'personal' || mobileTab === 'personal'
              ? 'text-amber-300'
              : 'text-neutral-400 hover:text-neutral-200',
          )}
        >
          <Flame className="h-4 w-4" aria-hidden="true" />
          <span>Leaks</span>
        </button>

        <button
          type="button"
          role="tab"
          data-testid="mobile-progress-tab"
          aria-label="Progress"
          aria-selected={workspaceView === 'progress' || mobileTab === 'progress'}
          onClick={() => {
            setWorkspaceView('progress');
            setMobileTab('progress');
          }}
          className={clsx(
            'flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition',
            workspaceView === 'progress' || mobileTab === 'progress'
              ? 'text-violet-300'
              : 'text-neutral-400 hover:text-neutral-200',
          )}
        >
          <BarChart3 className="h-4 w-4" aria-hidden="true" />
          <span>Progress</span>
        </button>

        <button
          type="button"
          role="tab"
          data-testid="mobile-builder-tab"
          aria-selected={builderOpen}
          onClick={() => setBuilderOpen(true)}
          className={clsx(
            'flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition',
            builderOpen ? 'text-violet-300' : 'text-neutral-400 hover:text-neutral-200',
          )}
        >
          <Sparkles className="h-4 w-4" aria-hidden="true" />
          <span>Builder</span>
        </button>

        <button
          type="button"
          role="tab"
          data-testid="mobile-sync-tab"
          aria-selected={mobileTab === 'sync'}
          onClick={() => {
            setMobileTab('sync');
            void handleSync();
          }}
          className={clsx(
            'flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition',
            mobileTab === 'sync' ? 'text-sky-300' : 'text-neutral-400 hover:text-neutral-200',
          )}
        >
          <CloudUpload className="h-4 w-4" aria-hidden="true" />
          <span>Sync</span>
        </button>
      </nav>

      {/* Study Import Post-Merge Toast */}
      {importToast && !studyImportOpen && (
        <div
          role="status"
          data-testid="study-import-toast"
          className="fixed right-3 bottom-36 z-40 max-w-sm rounded-xl border border-emerald-400/40 bg-neutral-900/95 p-3.5 text-xs text-neutral-100 shadow-2xl backdrop-blur lg:right-5 lg:bottom-5"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
              <div className="space-y-1">
                <div className="font-semibold text-emerald-100">
                  Study merged into {importToast.repertoire.name}
                </div>
                <div className="text-[11px] text-neutral-300">
                  +{importToast.newCardsQueuedCount} new cards · {importToast.transpositionMergesCount}{' '}
                  transpositions unified · {importToast.conflictsResolvedCount} conflicts resolved ·{' '}
                  {importToast.preservedFsrsCardsCount} FSRS cards untouched
                </div>
                {importToast.newlyAddedTrainableNodes.length > 0 && (
                  <button
                    type="button"
                    data-testid="toast-drill-new-lines-btn"
                    onClick={() => {
                      setCustomDrillNodes(importToast.newlyAddedTrainableNodes);
                      setDrillSessionKey((k) => k + 1);
                      setWorkspaceView('drill');
                      setMobileTab('drill');
                      setImportToast(null);
                    }}
                    className="mt-1 inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500"
                  >
                    <Play className="h-3 w-3" aria-hidden="true" />
                    Start Drilling New Lines
                  </button>
                )}
              </div>
            </div>
            <button
              type="button"
              aria-label="Dismiss import confirmation"
              onClick={() => setImportToast(null)}
              className="rounded p-1 text-neutral-400 hover:bg-white/10 hover:text-white"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* Lichess Study Import Wizard Modal (lazy-loaded on first open) */}
      {studyImportMounted && (
        <Suspense
          fallback={
            studyImportOpen ? (
              <div
                role="status"
                className="fixed inset-0 z-50 flex items-center justify-center gap-2 bg-black/60 text-sm text-neutral-200"
              >
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                Loading Study Importer…
              </div>
            ) : null
          }
        >
          <StudyImportModal
            open={studyImportOpen}
            onClose={() => setStudyImportOpen(false)}
            repertoires={repertoires}
            activeRepertoire={activeRepertoire}
            personalBooks={personalBooksByColor}
            apiBaseUrl={apiBaseUrl}
            onImportComplete={handleStudyImportComplete}
          />
        </Suspense>
      )}

      {/* Lichess Opening Auto-Builder Modal (lazy-loaded on first open) */}
      {builderMounted && (
        <Suspense
          fallback={
            builderOpen ? (
              <div
                role="status"
                className="fixed inset-0 z-50 flex items-center justify-center gap-2 bg-black/60 text-sm text-neutral-200"
              >
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                Loading Venom Builder…
              </div>
            ) : null
          }
        >
          <AutoBuilderModal
            open={builderOpen}
            onClose={() => setBuilderOpen(false)}
            onComplete={handleBuilderComplete}
            existingRepertoire={activeRepertoire}
            currentBoardFen={currentBoardFen}
            currentBoardSanPath={currentBoardSanPath}
            personalBooks={personalBooksByColor}
            evaluateMoveDropCp={builderCandidateEvaluator}
          />
        </Suspense>
      )}
    </div>
  );
}
