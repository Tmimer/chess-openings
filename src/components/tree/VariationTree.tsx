import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { clsx } from 'clsx';
import {
  ArrowUpToLine,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  EyeOff,
  FileText,
  GitBranch,
  GitMerge,
  ListTree,
  MessageSquarePlus,
  Play,
  Plus,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  compilePgnToRepertoire,
  exportRepertoireToPgn,
  parseComment,
} from '../../core/pgnCompiler';
import type {
  ArrowBrush,
  Color,
  NormalizedFen,
  Repertoire,
  RepertoireEdge,
  RepertoireNode,
} from '../../core/types';
import {
  BRUSH_OPTIONS,
  buildContextLookahead,
  buildStudyTablePairs,
  buildTreeModel,
  collectSubtreeTrainableNodes,
  findTranspositionRows,
  formatAnnotationsToTags,
  getFsrsStatus,
  LETTER_BY_BRUSH,
  mergeImportedIntoRepertoire,
  NAG_SUFFIX,
  previewSideline,
  summarizeFsrsCounts,
  updateRepertoireEdgeAnnotation,
} from './treeUtils';
import type { FsrsStatusInfo, StudySidelineBlock, TreeRow } from './treeUtils';
import { countMovesRemovedByDelete, deleteEdge, promoteEdge } from './repertoireEdits';

/* -------------------------------------------------------------------------- */
/* Props                                                                      */
/* -------------------------------------------------------------------------- */

export type VariationTreeViewMode = 'context' | 'study';

export interface VariationTreeProps {
  repertoire: Repertoire;
  /** Currently focused/selected normalized FEN (tracks board during drills). */
  selectedFen?: NormalizedFen;
  /** Default view mode (`'context'` Active Branch during drills, or `'study'` Compact Study Notation). */
  defaultViewMode?: VariationTreeViewMode;
  /** Called when the user clicks/focuses any node in the tree. */
  onSelectNode?: (fen: NormalizedFen, edge?: RepertoireEdge, parentFen?: NormalizedFen) => void;
  /** Called when the user starts a drill from a node's subtree. */
  onDrillSubtree?: (nodes: RepertoireNode[], startFen: NormalizedFen) => void;
  /** Called when PGN import or inline comment/annotation editing updates the repertoire. */
  onRepertoireChange?: (repertoire: Repertoire) => void;
  /** Hide every move and comment (the board next to the tree is asking for one), until `onReveal`. */
  concealed?: boolean;
  onReveal?: () => void;
  /** Whether the PGN panel is open. Omit to let the tree manage it. */
  pgnOpen?: boolean;
  onPgnOpenChange?: (open: boolean) => void;
  /** Clock used for FSRS `Due` evaluation (defaults to `() => new Date()`). */
  now?: () => Date;
  className?: string;
}

/* -------------------------------------------------------------------------- */
/* Subcomponents                                                              */
/* -------------------------------------------------------------------------- */

function FsrsBadges({ status, compact = false }: { status: FsrsStatusInfo; compact?: boolean }) {
  const pad = compact ? 'px-1 py-0.5 text-[9px]' : 'px-1.5 py-0.5 text-[10px]';
  return (
    <span className="inline-flex flex-wrap items-center gap-1" data-testid="fsrs-badges">
      <span
        className={clsx(
          'rounded font-semibold uppercase tracking-wide ring-1',
          pad,
          status.label === 'New' && 'bg-sky-500/15 text-sky-200 ring-sky-400/40',
          status.label === 'Learning' && 'bg-amber-500/15 text-amber-200 ring-amber-400/40',
          status.label === 'Review' && 'bg-emerald-500/15 text-emerald-200 ring-emerald-400/40',
        )}
      >
        {status.label}
      </span>
      {status.isDue && (
        <span className={clsx('rounded bg-red-500/20 font-semibold uppercase tracking-wide text-red-200 ring-1 ring-red-400/40', pad)}>
          Due
        </span>
      )}
      {status.isLapsed && (
        <span className={clsx('rounded bg-orange-500/20 font-semibold uppercase tracking-wide text-orange-200 ring-1 ring-orange-400/40', pad)}>
          Lapsed{status.lapses > 0 ? ` (${status.lapses})` : ''}
        </span>
      )}
      <span
        className={clsx('rounded bg-white/5 font-mono text-neutral-300 ring-1 ring-white/10', pad)}
        title={`Stability: ${status.stabilityDays.toFixed(1)} days`}
      >
        {status.stabilityDays.toFixed(1)}d
      </span>
    </span>
  );
}

interface EdgeEditorProps {
  edge: RepertoireEdge;
  onSave: (comment: string, cal: string, csl: string) => void;
  onCancel: () => void;
}

function EdgeAnnotationEditor({ edge, onSave, onCancel }: EdgeEditorProps) {
  const initialTags = useMemo(() => formatAnnotationsToTags(edge.annotations), [edge.annotations]);
  const [comment, setComment] = useState(edge.comment ?? '');
  const [cal, setCal] = useState(initialTags.cal);
  const [csl, setCsl] = useState(initialTags.csl);

  const [arrowBrush, setArrowBrush] = useState<ArrowBrush>('green');
  const [arrowOrig, setArrowOrig] = useState('');
  const [arrowDest, setArrowDest] = useState('');

  const [circleBrush, setCircleBrush] = useState<ArrowBrush>('green');
  const [circleSq, setCircleSq] = useState('');

  const previewAnnotations = useMemo(
    () => parseComment(`${cal ? `[%cal ${cal}]` : ''} ${csl ? `[%csl ${csl}]` : ''}`).annotations,
    [cal, csl],
  );

  const handleAddArrow = () => {
    const orig = arrowOrig.trim().toLowerCase();
    const dest = arrowDest.trim().toLowerCase();
    if (!/^[a-h][1-8]$/.test(orig) || !/^[a-h][1-8]$/.test(dest)) return;
    const token = `${LETTER_BY_BRUSH[arrowBrush]}${orig}${dest}`;
    setCal((prev) => (prev.trim() ? `${prev.trim()}, ${token}` : token));
    setArrowOrig('');
    setArrowDest('');
  };

  const handleAddCircle = () => {
    const sq = circleSq.trim().toLowerCase();
    if (!/^[a-h][1-8]$/.test(sq)) return;
    const token = `${LETTER_BY_BRUSH[circleBrush]}${sq}`;
    setCsl((prev) => (prev.trim() ? `${prev.trim()}, ${token}` : token));
    setCircleSq('');
  };

  const removeArrow = (index: number) => {
    const nextArrows = previewAnnotations.arrows.filter((_, i) => i !== index);
    setCal(nextArrows.map((a) => `${LETTER_BY_BRUSH[a.brush]}${a.orig}${a.dest}`).join(', '));
  };

  const removeCircle = (index: number) => {
    const nextCircles = previewAnnotations.circles.filter((_, i) => i !== index);
    setCsl(
      nextCircles
        .map(
          (c) =>
            `${LETTER_BY_BRUSH[(c.brush as ArrowBrush) in LETTER_BY_BRUSH ? (c.brush as ArrowBrush) : 'green']}${c.square}`,
        )
        .join(', '),
    );
  };

  return (
    <div
      data-testid={`edge-editor-${edge.uci}`}
      onClick={(e) => e.stopPropagation()}
      className="mt-2 space-y-3 rounded-xl bg-neutral-950 p-3 text-xs ring-1 ring-violet-400/40"
    >
      <label className="block">
        <span className="mb-1 block font-medium text-neutral-300">Coaching Comment ({edge.san})</span>
        <textarea
          rows={2}
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder="Explain the idea behind this move…"
          aria-label={`Comment for ${edge.san}`}
          className="w-full rounded-lg bg-neutral-900 px-2.5 py-1.5 text-neutral-100 ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-violet-400"
        />
      </label>

      <div className="space-y-1.5">
        <label className="block">
          <span className="mb-1 block font-medium text-neutral-300">[%cal] Arrows</span>
          <input
            type="text"
            value={cal}
            onChange={(e) => setCal(e.target.value)}
            placeholder="e.g. Ge2e4, Rd7d5"
            aria-label={`[%cal] Arrows for ${edge.san}`}
            className="w-full rounded-lg bg-neutral-900 px-2.5 py-1.5 font-mono text-neutral-100 ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-violet-400"
          />
        </label>
        <div className="flex flex-wrap items-center gap-1.5">
          <select
            value={arrowBrush}
            onChange={(e) => setArrowBrush(e.target.value as ArrowBrush)}
            aria-label="Arrow color"
            className="rounded bg-neutral-900 px-2 py-1 ring-1 ring-white/15"
          >
            {BRUSH_OPTIONS.map((b) => (
              <option key={b.value} value={b.value}>
                {b.label} ({b.letter})
              </option>
            ))}
          </select>
          <input
            type="text"
            maxLength={2}
            value={arrowOrig}
            onChange={(e) => setArrowOrig(e.target.value)}
            placeholder="from (e2)"
            aria-label="Arrow origin square"
            className="w-20 rounded bg-neutral-900 px-2 py-1 font-mono ring-1 ring-white/15"
          />
          <input
            type="text"
            maxLength={2}
            value={arrowDest}
            onChange={(e) => setArrowDest(e.target.value)}
            placeholder="to (e4)"
            aria-label="Arrow destination square"
            className="w-20 rounded bg-neutral-900 px-2 py-1 font-mono ring-1 ring-white/15"
          />
          <button
            type="button"
            onClick={handleAddArrow}
            className="inline-flex items-center gap-1 rounded bg-white/10 px-2 py-1 font-medium hover:bg-white/20"
          >
            <Plus className="h-3 w-3" />
            Add Arrow
          </button>
        </div>
        {previewAnnotations.arrows.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {previewAnnotations.arrows.map((a, i) => (
              <button
                key={`${a.brush}-${a.orig}-${a.dest}-${i}`}
                type="button"
                onClick={() => removeArrow(i)}
                title="Remove arrow"
                className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2 py-0.5 font-mono text-[11px] hover:bg-red-500/20"
              >
                <span>
                  {LETTER_BY_BRUSH[a.brush]}:{a.orig}→{a.dest}
                </span>
                <Trash2 className="h-2.5 w-2.5" />
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="space-y-1.5">
        <label className="block">
          <span className="mb-1 block font-medium text-neutral-300">[%csl] Circles</span>
          <input
            type="text"
            value={csl}
            onChange={(e) => setCsl(e.target.value)}
            placeholder="e.g. Ge4, Yd5"
            aria-label={`[%csl] Circles for ${edge.san}`}
            className="w-full rounded-lg bg-neutral-900 px-2.5 py-1.5 font-mono text-neutral-100 ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-violet-400"
          />
        </label>
        <div className="flex flex-wrap items-center gap-1.5">
          <select
            value={circleBrush}
            onChange={(e) => setCircleBrush(e.target.value as ArrowBrush)}
            aria-label="Circle color"
            className="rounded bg-neutral-900 px-2 py-1 ring-1 ring-white/15"
          >
            {BRUSH_OPTIONS.map((b) => (
              <option key={b.value} value={b.value}>
                {b.label} ({b.letter})
              </option>
            ))}
          </select>
          <input
            type="text"
            maxLength={2}
            value={circleSq}
            onChange={(e) => setCircleSq(e.target.value)}
            placeholder="square (e4)"
            aria-label="Circle square"
            className="w-24 rounded bg-neutral-900 px-2 py-1 font-mono ring-1 ring-white/15"
          />
          <button
            type="button"
            onClick={handleAddCircle}
            className="inline-flex items-center gap-1 rounded bg-white/10 px-2 py-1 font-medium hover:bg-white/20"
          >
            <Plus className="h-3 w-3" />
            Add Circle
          </button>
        </div>
        {previewAnnotations.circles.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {previewAnnotations.circles.map((c, i) => (
              <button
                key={`${c.brush}-${c.square}-${i}`}
                type="button"
                onClick={() => removeCircle(i)}
                title="Remove circle"
                className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2 py-0.5 font-mono text-[11px] hover:bg-red-500/20"
              >
                <span>
                  {LETTER_BY_BRUSH[(c.brush as ArrowBrush) in LETTER_BY_BRUSH ? (c.brush as ArrowBrush) : 'green']}:
                  {c.square}
                </span>
                <Trash2 className="h-2.5 w-2.5" />
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="flex justify-end gap-2 pt-1">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg px-2.5 py-1 text-neutral-300 ring-1 ring-white/15 hover:bg-white/10"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => onSave(comment, cal, csl)}
          className="rounded-lg bg-violet-600 px-3 py-1 font-semibold text-white hover:bg-violet-500"
        >
          Save Notes
        </button>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const COLLAPSED_SIDELINE_PREVIEW_MOVES = 3;

function formatShortSanWithNag(edge: RepertoireEdge): string {
  const nags = edge.nags.map((n) => NAG_SUFFIX[n] ?? '').join('');
  return `${edge.san}${nags}`;
}

/* -------------------------------------------------------------------------- */
/* Main Component                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Compact Lichess-style DAG Variation Tree explorer featuring:
 *  - Mode A ("Active Branch / Context View", default during drills): breadcrumb path,
 *    immediate candidate moves, and up to 3 plies of lookahead, following the active board.
 *  - Mode B ("Compact Study Notation"): 2-column mainline table + collapsible inline
 *    sidelines with `[+N moves]` toggles.
 *  - Transposition badges, FSRS indicators, subtree drill triggers, PGN Import/Export,
 *    and inline `[%cal]` / `[%csl]` / comment editor.
 */
export function VariationTree({
  repertoire,
  selectedFen,
  defaultViewMode = 'context',
  onSelectNode,
  onDrillSubtree,
  onRepertoireChange,
  concealed = false,
  onReveal,
  pgnOpen: pgnOpenProp,
  onPgnOpenChange,
  now = () => new Date(),
  className,
}: VariationTreeProps) {
  const [internalSelectedFen, setInternalSelectedFen] = useState<NormalizedFen>(repertoire.rootFen);
  const [viewMode, setViewMode] = useState<VariationTreeViewMode>(defaultViewMode);
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set());
  const [expandedSidelines, setExpandedSidelines] = useState<Set<string>>(() => new Set());
  const [editingEdge, setEditingEdge] = useState<{ repId: string; key: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ repId: string; key: string } | null>(null);

  const [pgnOpenState, setPgnOpenState] = useState(false);
  const pgnOpen = pgnOpenProp ?? pgnOpenState;
  const setPgnOpen = (open: boolean) => {
    setPgnOpenState(open);
    onPgnOpenChange?.(open);
  };
  const [importPgn, setImportPgn] = useState('');
  const [importNameDraft, setImportNameDraft] = useState<{ repId: string; value: string } | null>(null);
  const [importColorDraft, setImportColorDraft] = useState<{ repId: string; value: Color } | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [copiedPgn, setCopiedPgn] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const importName = importNameDraft?.repId === repertoire.id ? importNameDraft.value : repertoire.name;
  const importColor = importColorDraft?.repId === repertoire.id ? importColorDraft.value : repertoire.color;
  const editingEdgeKey = editingEdge?.repId === repertoire.id ? editingEdge.key : null;
  const pendingDeleteKey = pendingDelete?.repId === repertoire.id ? pendingDelete.key : null;

  const activeFen =
    selectedFen && repertoire.nodes[selectedFen]
      ? selectedFen
      : repertoire.nodes[internalSelectedFen]
        ? internalSelectedFen
        : repertoire.rootFen;
  const nowDate = now();

  const { rows, incomingCounts, collapsibleKeys: studyCollapsibleKeys } = useMemo(
    () => buildTreeModel(repertoire),
    [repertoire],
  );

  const { breadcrumbs, candidates, collapsibleKeys: contextCollapsibleKeys } = useMemo(
    () => buildContextLookahead(repertoire, activeFen, incomingCounts, 3),
    [repertoire, activeFen, incomingCounts],
  );

  const rootBlackToMove = repertoire.rootFen.split(' ')[1] === 'b';
  const studyPairs = useMemo(
    () => buildStudyTablePairs(rows, rootBlackToMove),
    [rows, rootBlackToMove],
  );
  const allTranspositions = useMemo(() => findTranspositionRows(rows), [rows]);

  const exportedPgn = useMemo(() => exportRepertoireToPgn(repertoire), [repertoire]);
  const fsrsSummary = useMemo(() => summarizeFsrsCounts(repertoire, nowDate), [repertoire, nowDate]);

  const rootNode = repertoire.nodes[repertoire.rootFen];
  const rootIncoming = incomingCounts.get(repertoire.rootFen) ?? 0;
  const rootFsrs = getFsrsStatus(rootNode?.card, nowDate);
  const rootTrainable = useMemo(
    () => collectSubtreeTrainableNodes(repertoire, repertoire.rootFen),
    [repertoire],
  );

  // Auto-scroll active node into view inside the bounded panel
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>('[data-active-node="true"]');
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [activeFen, viewMode]);

  const handleSelectPosition = (fen: NormalizedFen, edge?: RepertoireEdge, parentFen?: NormalizedFen) => {
    setInternalSelectedFen(fen);
    onSelectNode?.(fen, edge, parentFen);
  };

  const handleDrill = (startFen: NormalizedFen) => {
    const nodes = collectSubtreeTrainableNodes(repertoire, startFen);
    onDrillSubtree?.(nodes, startFen);
  };

  const toggleCollapse = (key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSidelineExpanded = (key: string) => {
    setExpandedSidelines((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const allSidelineKeys = useMemo(() => {
    const keys: string[] = [];
    for (const pair of studyPairs) {
      for (const s of pair.whiteSidelines) keys.push(s.key);
      for (const s of pair.blackSidelines) keys.push(s.key);
    }
    return keys;
  }, [studyPairs]);

  const handleExpandAll = () => {
    setCollapsedKeys(new Set());
    setExpandedSidelines(new Set(allSidelineKeys));
  };

  const handleCollapseAll = () => {
    const combined =
      viewMode === 'context' ? contextCollapsibleKeys : studyCollapsibleKeys;
    setCollapsedKeys(new Set(combined));
    setExpandedSidelines(new Set());
  };

  const handleCopyPgn = async () => {
    try {
      await globalThis.navigator?.clipboard?.writeText(exportedPgn);
      setCopiedPgn(true);
      setTimeout(() => setCopiedPgn(false), 1800);
    } catch {
      setCopiedPgn(false);
    }
  };

  const handleDownloadPgn = () => {
    const blob = new Blob([exportedPgn], { type: 'application/x-chess-pgn;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${repertoire.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'repertoire'}.pgn`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const runPgnImport = (mergeIntoCurrent: boolean) => {
    setImportError(null);
    if (!importPgn.trim()) {
      setImportError('Paste PGN text before importing.');
      return;
    }
    try {
      const compiled = compilePgnToRepertoire(
        importPgn,
        importName.trim() || repertoire.name,
        importColor,
        { now: now() },
      );
      const nextRep = mergeIntoCurrent ? mergeImportedIntoRepertoire(repertoire, compiled) : compiled;
      onRepertoireChange?.(nextRep);
      setImportPgn('');
      // Switch to Compact Study Notation so all newly imported lines & annotations are immediately visible
      setViewMode('study');
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePgnFile = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setImportPgn(text);
    setImportError(null);
  };

  /* ----------------------- Move editing (promote / delete) ----------------- */

  const renderEditButtons = (parentFen: NormalizedFen, edge: RepertoireEdge, isMainLine: boolean) => {
    if (!onRepertoireChange) return null;
    const key = `${parentFen}::${edge.uci}`;
    return (
      <>
        {!isMainLine && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRepertoireChange(promoteEdge(repertoire, parentFen, edge.uci));
            }}
            aria-label={`Make ${edge.san} the main line`}
            title="Make main line"
            className="rounded p-1 text-neutral-400 hover:bg-white/10 hover:text-white"
          >
            <ArrowUpToLine className="h-3 w-3" />
          </button>
        )}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setPendingDelete((cur) =>
              cur?.repId === repertoire.id && cur.key === key ? null : { repId: repertoire.id, key },
            );
          }}
          aria-label={`Delete ${edge.san} and the moves after it`}
          title="Delete move"
          className="rounded p-1 text-neutral-400 hover:bg-red-500/20 hover:text-red-200"
        >
          <Trash2 className="h-3 w-3" />
        </button>
      </>
    );
  };

  const renderDeleteConfirm = (parentFen: NormalizedFen, edge: RepertoireEdge) => {
    if (pendingDeleteKey !== `${parentFen}::${edge.uci}` || !onRepertoireChange) return null;
    const removed = countMovesRemovedByDelete(repertoire, parentFen, edge.uci);
    const later = removed - 1;
    return (
      <div
        role="alertdialog"
        aria-label={`Confirm deleting ${edge.san}`}
        data-testid={`delete-confirm-${edge.uci}`}
        onClick={(e) => e.stopPropagation()}
        className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-red-950/60 px-2.5 py-1.5 text-[11px] text-red-100 ring-1 ring-red-400/40"
      >
        <span>
          Delete <span className="font-mono font-semibold">{edge.san}</span>
          {later > 0 ? ` and ${later} later move${later === 1 ? '' : 's'}` : ''}? This can&apos;t be undone.
        </span>
        <span className="flex gap-1.5">
          <button
            type="button"
            onClick={() => setPendingDelete(null)}
            className="rounded px-2 py-0.5 text-neutral-200 ring-1 ring-white/20 hover:bg-white/10"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => {
              setPendingDelete(null);
              onRepertoireChange(deleteEdge(repertoire, parentFen, edge.uci).repertoire);
            }}
            className="rounded bg-red-600 px-2 py-0.5 font-semibold text-white hover:bg-red-500"
          >
            Delete
          </button>
        </span>
      </div>
    );
  };

  /* --------------------------- Mode A Renderer ---------------------------- */

  const renderContextRow = (row: TreeRow, lookaheadDepth: number) => {
    const hasChildren = row.children.length > 0;
    const isExpanded = !collapsedKeys.has(row.key);
    const isSelected = activeFen === row.edge.nextFen;
    const editId = `${row.parentFen}::${row.edge.uci}`;
    const isEditing = editingEdgeKey === editId;
    const fsrs = getFsrsStatus(row.targetNode?.card, nowDate);
    const subtreeTrainable = collectSubtreeTrainableNodes(repertoire, row.edge.nextFen);
    const arrowCount = row.edge.annotations.arrows.length;
    const circleCount = row.edge.annotations.circles.length;

    return (
      <li key={row.key} className="select-none">
        <div
          role="treeitem"
          aria-expanded={hasChildren ? isExpanded : undefined}
          aria-selected={isSelected}
          data-testid={`tree-node-${row.edge.uci}`}
          data-active-node={isSelected ? 'true' : undefined}
          onClick={() => handleSelectPosition(row.edge.nextFen, row.edge, row.parentFen)}
          className={clsx(
            'group cursor-pointer rounded-xl border px-2.5 transition',
            lookaheadDepth === 0 ? 'py-2' : 'py-1.5',
            isSelected
              ? 'border-violet-400/70 bg-violet-500/15'
              : 'border-white/5 bg-neutral-900/60 hover:border-white/15 hover:bg-neutral-900',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {hasChildren ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleCollapse(row.key);
                  }}
                  aria-label={isExpanded ? `Collapse ${row.moveLabel}` : `Expand ${row.moveLabel}`}
                  className="rounded p-0.5 text-neutral-400 hover:bg-white/10 hover:text-white"
                >
                  {isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                </button>
              ) : (
                <span className="inline-block w-4" aria-hidden="true" />
              )}

              <span
                className={clsx(
                  'font-mono font-semibold',
                  lookaheadDepth === 0 ? 'text-sm' : 'text-xs',
                  row.isMainLine ? 'text-white' : 'text-neutral-300',
                )}
              >
                {row.moveLabel}
              </span>

              {!row.isMainLine && (
                <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-neutral-300">
                  Alt
                </span>
              )}

              {row.isTransposition && (
                <span
                  data-testid="transposition-badge"
                  className="inline-flex items-center gap-1 rounded-full bg-purple-500/20 px-2 py-0.5 text-[10px] font-semibold text-purple-200 ring-1 ring-purple-400/50"
                >
                  <GitMerge className="h-3 w-3" />
                  Transposition ×{row.incomingCount}
                </span>
              )}

              {fsrs && <FsrsBadges status={fsrs} compact={lookaheadDepth > 0} />}

              {row.edge.venomScore !== undefined && (
                <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-medium text-violet-200">
                  V {row.edge.venomScore.toFixed(0)}
                </span>
              )}

              {(arrowCount > 0 || circleCount > 0) && (
                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-200">
                  {arrowCount > 0 ? `${arrowCount}↗` : ''}
                  {arrowCount > 0 && circleCount > 0 ? ' ' : ''}
                  {circleCount > 0 ? `${circleCount}○` : ''}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setEditingEdge((cur) =>
                    cur?.repId === repertoire.id && cur.key === editId
                      ? null
                      : { repId: repertoire.id, key: editId },
                  );
                }}
                aria-label={`Edit notes for ${row.edge.san}`}
                className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] text-neutral-300 hover:bg-white/10 hover:text-white"
              >
                <MessageSquarePlus className="h-3.5 w-3.5" />
                {lookaheadDepth === 0 && <span className="hidden sm:inline">Notes</span>}
              </button>

              {renderEditButtons(row.parentFen, row.edge, row.isMainLine)}

              {onDrillSubtree && subtreeTrainable.length > 0 && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDrill(row.edge.nextFen);
                  }}
                  aria-label={`Drill subtree from ${row.edge.san}`}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/20 px-2 py-1 text-[11px] font-medium text-emerald-200 ring-1 ring-emerald-400/30 hover:bg-emerald-600/35"
                >
                  <Play className="h-3 w-3" />
                  <span>Drill</span>
                </button>
              )}
            </div>
          </div>

          {row.edge.comment && !isEditing && (
            <p className="mt-1 pl-5 text-[11px] italic text-neutral-300">{row.edge.comment}</p>
          )}

          {renderDeleteConfirm(row.parentFen, row.edge)}

          {isEditing && (
            <EdgeAnnotationEditor
              edge={row.edge}
              onCancel={() => setEditingEdge(null)}
              onSave={(commentText, calText, cslText) => {
                const updated = updateRepertoireEdgeAnnotation(
                  repertoire,
                  row.parentFen,
                  row.edge.uci,
                  commentText,
                  calText,
                  cslText,
                );
                onRepertoireChange?.(updated);
                setEditingEdge(null);
              }}
            />
          )}
        </div>

        {hasChildren && isExpanded && (
          <ul
            role="group"
            data-testid={lookaheadDepth === 0 ? 'context-lookahead' : undefined}
            className="mt-1 space-y-1 border-l border-white/10 pl-3"
          >
            {row.children.map((child) => renderContextRow(child, lookaheadDepth + 1))}
          </ul>
        )}
      </li>
    );
  };

  /* --------------------------- Mode B Renderer ---------------------------- */

  const renderStudyMainCell = (row: TreeRow | undefined, emptyLabel = '…') => {
    if (!row) {
      return <td className="px-2 py-1.5 font-mono text-neutral-500">{emptyLabel}</td>;
    }

    const isSelected = activeFen === row.edge.nextFen;
    const fsrs = getFsrsStatus(row.targetNode?.card, nowDate);
    const editId = `${row.parentFen}::${row.edge.uci}`;
    const subtreeTrainable = collectSubtreeTrainableNodes(repertoire, row.edge.nextFen);

    return (
      <td className="px-1.5 py-1 align-top">
        <div
          role="treeitem"
          aria-selected={isSelected}
          data-testid={`tree-node-${row.edge.uci}`}
          data-active-node={isSelected ? 'true' : undefined}
          onClick={() => handleSelectPosition(row.edge.nextFen, row.edge, row.parentFen)}
          className={clsx(
            'group flex cursor-pointer flex-col gap-0.5 rounded-lg border px-2 py-1 transition',
            isSelected
              ? 'border-violet-400/70 bg-violet-500/20'
              : 'border-transparent bg-neutral-950/60 hover:border-white/15 hover:bg-neutral-800/70',
          )}
        >
          <div className="flex items-center justify-between gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              <span className="font-mono text-xs font-semibold text-white">
                {formatShortSanWithNag(row.edge)}
              </span>
              {row.isTransposition && (
                <span
                  data-testid="transposition-badge"
                  className="inline-flex items-center gap-0.5 rounded-full bg-purple-500/25 px-1.5 py-0.5 text-[9px] font-semibold text-purple-200 ring-1 ring-purple-400/50"
                >
                  <GitMerge className="h-2.5 w-2.5" />
                  Transposition ×{row.incomingCount}
                </span>
              )}
              {fsrs && <FsrsBadges status={fsrs} compact />}
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setEditingEdge((cur) =>
                    cur?.repId === repertoire.id && cur.key === editId
                      ? null
                      : { repId: repertoire.id, key: editId },
                  );
                }}
                aria-label={`Edit notes for ${row.edge.san}`}
                title="Edit Notes & Arrows"
                className="rounded p-1 text-neutral-400 hover:bg-white/10 hover:text-white"
              >
                <MessageSquarePlus className="h-3 w-3" />
              </button>
              {isSelected && renderEditButtons(row.parentFen, row.edge, row.isMainLine)}
              {onDrillSubtree && subtreeTrainable.length > 0 && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDrill(row.edge.nextFen);
                  }}
                  aria-label={`Drill subtree from ${row.edge.san}`}
                  title="Drill from here"
                  className="rounded p-1 text-emerald-300 hover:bg-emerald-500/20"
                >
                  <Play className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          {row.edge.comment && (
            <p className="line-clamp-2 text-[10px] italic text-neutral-300">{row.edge.comment}</p>
          )}
          {renderDeleteConfirm(row.parentFen, row.edge)}
          {row.isTranspositionRef && (
            <p className="text-[10px] text-purple-300/80">Merged transposition — expanded in primary branch</p>
          )}
        </div>
      </td>
    );
  };

  const renderSidelineBlock = (block: StudySidelineBlock) => {
    const isExpanded = expandedSidelines.has(block.key);
    const totalMoves = block.moves.length;
    const canCollapse = totalMoves > COLLAPSED_SIDELINE_PREVIEW_MOVES;
    const isPreview = canCollapse && !isExpanded;
    const visibleTokens = isPreview
      ? previewSideline(block.tokens, COLLAPSED_SIDELINE_PREVIEW_MOVES)
      : block.tokens;
    const hiddenCount = isPreview ? totalMoves - COLLAPSED_SIDELINE_PREVIEW_MOVES : 0;

    return (
      <div
        key={block.key}
        data-testid={`study-sideline-${block.rootRow.edge.uci}`}
        className="flex flex-wrap items-center gap-1 rounded-lg bg-neutral-950/90 px-2 py-1 text-[11px] text-neutral-300 ring-1 ring-white/10"
      >
        <span className="font-mono text-neutral-500">(</span>
        {visibleTokens.map((m, index) => {
          if (typeof m === 'string') {
            return (
              <span key={`${index}${m}`} className="font-mono text-neutral-500">
                {m}
              </span>
            );
          }
          const isSelected = activeFen === m.edge.nextFen;
          const editId = `${m.parentFen}::${m.edge.uci}`;
          const subtreeTrainable = collectSubtreeTrainableNodes(repertoire, m.edge.nextFen);

          return (
            <span key={m.key} className="inline-flex flex-wrap items-center gap-1">
              <button
                type="button"
                data-testid={`tree-node-${m.edge.uci}`}
                data-active-node={isSelected ? 'true' : undefined}
                onClick={() => handleSelectPosition(m.edge.nextFen, m.edge, m.parentFen)}
                className={clsx(
                  'inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono transition',
                  isSelected
                    ? 'bg-violet-500/30 text-white ring-1 ring-violet-400'
                    : 'hover:bg-white/10 hover:text-white',
                )}
              >
                <span>{m.moveLabel}</span>
                {m.isTransposition && (
                  <span
                    data-testid="transposition-badge"
                    className="inline-flex items-center gap-0.5 rounded-full bg-purple-500/25 px-1.5 py-0.5 text-[9px] font-semibold text-purple-200 ring-1 ring-purple-400/50"
                  >
                    Transposition ×{m.incomingCount}
                  </span>
                )}
              </button>

              {m.edge.comment && (
                <span className="text-[10px] italic text-neutral-400">{m.edge.comment}</span>
              )}

              {m.isTranspositionRef && (
                <span className="text-[10px] text-purple-300/80">Merged transposition</span>
              )}

              {isSelected && (
                <span className="inline-flex items-center gap-0.5">
                  <button
                    type="button"
                    aria-label={`Edit notes for ${m.edge.san}`}
                    onClick={() =>
                      setEditingEdge((cur) =>
                        cur?.repId === repertoire.id && cur.key === editId
                          ? null
                          : { repId: repertoire.id, key: editId },
                      )
                    }
                    className="rounded p-0.5 text-neutral-300 hover:bg-white/10"
                  >
                    <MessageSquarePlus className="h-3 w-3" />
                  </button>
                  {renderEditButtons(m.parentFen, m.edge, m.isMainLine)}
                  {onDrillSubtree && subtreeTrainable.length > 0 && (
                    <button
                      type="button"
                      aria-label={`Drill subtree from ${m.edge.san}`}
                      onClick={() => handleDrill(m.edge.nextFen)}
                      className="rounded p-0.5 text-emerald-300 hover:bg-emerald-500/20"
                    >
                      <Play className="h-3 w-3" />
                    </button>
                  )}
                </span>
              )}
              {renderDeleteConfirm(m.parentFen, m.edge)}
            </span>
          );
        })}

        {hiddenCount > 0 && <span className="text-neutral-500">…</span>}
        <span className="font-mono text-neutral-500">)</span>

        {canCollapse && (
          <button
            type="button"
            data-testid={`sideline-expand-${block.rootRow.edge.uci}`}
            onClick={() => toggleSidelineExpanded(block.key)}
            className="ml-1 rounded bg-violet-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-violet-200 ring-1 ring-violet-400/40 hover:bg-violet-500/30"
          >
            {isExpanded ? 'Collapse' : `[+${hiddenCount} moves]`}
          </button>
        )}
      </div>
    );
  };

  /* --------------------------- Shared Transpositions Strip ---------------- */

  const visibleContextFens = useMemo(() => {
    const set = new Set<NormalizedFen>();
    for (const b of breadcrumbs) set.add(b.targetFen);
    const collect = (list: TreeRow[]) => {
      for (const r of list) {
        set.add(r.edge.nextFen);
        if (r.children.length > 0) collect(r.children);
      }
    };
    collect(candidates);
    return set;
  }, [breadcrumbs, candidates]);

  const offBranchTranspositions = useMemo(() => {
    const seen = new Set<NormalizedFen>();
    return allTranspositions.filter((t) => {
      if (visibleContextFens.has(t.edge.nextFen) || seen.has(t.edge.nextFen)) return false;
      seen.add(t.edge.nextFen);
      return true;
    });
  }, [allTranspositions, visibleContextFens]);

  /* -------------------------------- Render -------------------------------- */

  return (
    <section
      aria-label="Variation Tree Explorer"
      data-testid="variation-tree"
      className={clsx(
        'flex flex-col gap-3 rounded-2xl bg-neutral-900 p-4 text-neutral-100 ring-1 ring-white/10',
        className,
      )}
    >
      <header className="flex flex-wrap items-start justify-between gap-2 border-b border-white/10 pb-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold">{repertoire.name}</h2>
            <span className="rounded-full bg-white/10 px-2 py-0.5 text-[11px] font-medium text-neutral-200">
              {repertoire.color === 'w' ? 'White' : 'Black'}
            </span>
            <span className="text-xs text-neutral-400">
              {Object.keys(repertoire.nodes).length} positions
            </span>
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px]" data-testid="fsrs-summary">
            <span className="rounded bg-sky-500/15 px-2 py-0.5 text-sky-200">New: {fsrsSummary.newCount}</span>
            <span className="rounded bg-amber-500/15 px-2 py-0.5 text-amber-200">
              Learning: {fsrsSummary.learningCount}
            </span>
            <span
              className="rounded bg-red-500/15 px-2 py-0.5 text-red-200"
              title="Positions a drill would ask now, new ones included"
            >
              Due: {fsrsSummary.dueCount}
            </span>
            <span className="rounded bg-orange-500/15 px-2 py-0.5 text-orange-200">
              Lapsed: {fsrsSummary.lapsedCount}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* View Mode Toggle: Active Branch vs Compact Study Notation */}
          <div
            role="tablist"
            aria-label="Tree view mode"
            className="inline-flex items-center rounded-lg bg-neutral-950 p-0.5 ring-1 ring-white/10"
          >
            <button
              type="button"
              role="tab"
              data-testid="tree-mode-context"
              aria-selected={viewMode === 'context'}
              onClick={() => setViewMode('context')}
              className={clsx(
                'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition',
                viewMode === 'context'
                  ? 'bg-violet-600 text-white'
                  : 'text-neutral-300 hover:text-white',
              )}
            >
              <GitBranch className="h-3 w-3" />
              Active Branch
            </button>
            <button
              type="button"
              role="tab"
              data-testid="tree-mode-study"
              aria-selected={viewMode === 'study'}
              onClick={() => setViewMode('study')}
              className={clsx(
                'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition',
                viewMode === 'study'
                  ? 'bg-violet-600 text-white'
                  : 'text-neutral-300 hover:text-white',
              )}
            >
              <ListTree className="h-3 w-3" />
              Study Notation
            </button>
          </div>

          <button
            type="button"
            onClick={handleExpandAll}
            className="rounded-lg px-2 py-1 text-[11px] text-neutral-300 ring-1 ring-white/10 hover:bg-white/10"
          >
            Expand All
          </button>
          <button
            type="button"
            onClick={handleCollapseAll}
            className="rounded-lg px-2 py-1 text-[11px] text-neutral-300 ring-1 ring-white/10 hover:bg-white/10"
          >
            Collapse All
          </button>
          <button
            type="button"
            aria-expanded={pgnOpen}
            onClick={() => setPgnOpen(!pgnOpen)}
            className={clsx(
              'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold ring-1 transition',
              pgnOpen
                ? 'bg-violet-600 text-white ring-violet-400'
                : 'bg-neutral-950 text-neutral-200 ring-white/15 hover:bg-white/10',
            )}
          >
            <FileText className="h-3.5 w-3.5" />
            PGN Import / Export
          </button>
        </div>
      </header>

      {pgnOpen && (
        <section
          aria-label="PGN Import and Export"
          data-testid="pgn-panel"
          className="grid grid-cols-1 gap-4 rounded-xl bg-neutral-950 p-3.5 ring-1 ring-white/10"
        >
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-300">
                Export PGN
              </h3>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleCopyPgn}
                  className="inline-flex items-center gap-1 rounded-md bg-white/10 px-2.5 py-1 text-xs hover:bg-white/20"
                >
                  <Copy className="h-3 w-3" />
                  {copiedPgn ? 'Copied!' : 'Copy PGN'}
                </button>
                <button
                  type="button"
                  onClick={handleDownloadPgn}
                  className="inline-flex items-center gap-1 rounded-md bg-white/10 px-2.5 py-1 text-xs hover:bg-white/20"
                >
                  <Download className="h-3 w-3" />
                  Download
                </button>
              </div>
            </div>
            <textarea
              readOnly
              rows={6}
              value={exportedPgn}
              aria-label="Exported PGN"
              className="w-full rounded-lg bg-neutral-900 p-2.5 font-mono text-xs text-neutral-200 ring-1 ring-white/10"
            />
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-300">
                Import PGN
              </h3>
              <label className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-white/10 px-2.5 py-1 text-xs hover:bg-white/20">
                <Upload className="h-3 w-3" />
                <span>Load .pgn</span>
                <input
                  type="file"
                  accept=".pgn,text/plain"
                  className="hidden"
                  onChange={(e) => void handlePgnFile(e.target.files?.[0])}
                />
              </label>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <input
                type="text"
                value={importName}
                onChange={(e) => setImportNameDraft({ repId: repertoire.id, value: e.target.value })}
                placeholder="Repertoire Name"
                aria-label="Import Repertoire Name"
                className="col-span-2 rounded-lg bg-neutral-900 px-2.5 py-1.5 text-xs ring-1 ring-white/15"
              />
              <select
                value={importColor}
                onChange={(e) => setImportColorDraft({ repId: repertoire.id, value: e.target.value as Color })}
                aria-label="Import Repertoire Color"
                className="rounded-lg bg-neutral-900 px-2 py-1.5 text-xs ring-1 ring-white/15"
              >
                <option value="w">White</option>
                <option value="b">Black</option>
              </select>
            </div>

            <textarea
              rows={4}
              value={importPgn}
              onChange={(e) => setImportPgn(e.target.value)}
              placeholder="Paste PGN with variations, comments, [%cal], [%csl]…"
              aria-label="Import PGN Input"
              className="w-full rounded-lg bg-neutral-900 p-2.5 font-mono text-xs text-neutral-200 ring-1 ring-white/15"
            />

            {importError && (
              <p role="alert" className="text-xs text-red-300">
                {importError}
              </p>
            )}

            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => runPgnImport(true)}
                className="rounded-lg bg-white/10 px-3 py-1.5 text-xs font-medium hover:bg-white/20"
              >
                Merge PGN
              </button>
              <button
                type="button"
                onClick={() => runPgnImport(false)}
                className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                Import PGN
              </button>
            </div>
          </div>
        </section>
      )}

      {concealed ? (
        <div
          data-testid="tree-concealed"
          className="flex flex-col items-center gap-3 rounded-xl bg-neutral-950/70 p-6 text-center text-xs text-neutral-400 ring-1 ring-white/10"
        >
          <EyeOff className="h-5 w-5 text-emerald-300" aria-hidden="true" />
          <p>The moves are hidden while you recall this position.</p>
          <button
            type="button"
            data-testid="reveal-tree-btn"
            onClick={onReveal}
            className="rounded-lg px-3 py-1.5 font-medium text-neutral-200 ring-1 ring-white/15 hover:bg-white/10"
          >
            Show them anyway
          </button>
        </div>
      ) : (
        <>
      {/* Root Position Bar */}
      <div
        role="button"
        tabIndex={0}
        data-testid="tree-root-node"
        data-active-node={activeFen === repertoire.rootFen ? 'true' : undefined}
        onClick={() => handleSelectPosition(repertoire.rootFen)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleSelectPosition(repertoire.rootFen);
          }
        }}
        className={clsx(
          'flex cursor-pointer flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs transition',
          activeFen === repertoire.rootFen
            ? 'border-violet-400/70 bg-violet-500/15'
            : 'border-white/10 bg-neutral-950/70 hover:border-white/20',
        )}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-neutral-100">Root Position</span>
          {rootIncoming > 1 && (
            <span
              data-testid="transposition-badge"
              className="inline-flex items-center gap-1 rounded-full bg-purple-500/20 px-2 py-0.5 text-[10px] font-semibold text-purple-200 ring-1 ring-purple-400/50"
            >
              <GitMerge className="h-3 w-3" />
              Transposition ×{rootIncoming}
            </span>
          )}
          {rootFsrs && <FsrsBadges status={rootFsrs} />}
        </div>

        {onDrillSubtree && rootTrainable.length > 0 && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleDrill(repertoire.rootFen);
            }}
            aria-label="Drill from Root Position"
            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/20 px-2.5 py-1 text-xs font-medium text-emerald-200 ring-1 ring-emerald-400/30 hover:bg-emerald-600/35"
          >
            <Play className="h-3 w-3" />
            Drill All
          </button>
        )}
      </div>

      {/* Bounded Scrollable Tree Container */}
      <div
        ref={scrollContainerRef}
        data-testid="variation-tree-scroll"
        className="max-h-[calc(100vh-12rem)] space-y-3 overflow-y-auto pr-1"
      >
        {rows.length === 0 ? (
          <p className="rounded-xl bg-neutral-950/50 p-4 text-center text-xs text-neutral-400">
            No moves in this repertoire yet. Play a line on the board in Sandbox Mode and press{' '}
            <span className="font-semibold text-neutral-200">Add line to repertoire</span>, or import a PGN, or run
            the Venom Builder.
          </p>
        ) : viewMode === 'context' ? (
          <div className="space-y-3" data-testid="context-view">
            {/* Breadcrumb Path from Move 1 to Current Board FEN */}
            <nav aria-label="Active line breadcrumb" data-testid="context-breadcrumbs" className="flex flex-wrap items-center gap-1 rounded-xl bg-neutral-950/80 px-2.5 py-2 text-xs ring-1 ring-white/10">
              <button
                type="button"
                onClick={() => handleSelectPosition(repertoire.rootFen)}
                className={clsx(
                  'rounded px-1.5 py-0.5 font-medium transition',
                  breadcrumbs.length === 0
                    ? 'bg-violet-600/30 text-violet-100'
                    : 'text-neutral-300 hover:bg-white/10',
                )}
              >
                Start
              </button>
              {breadcrumbs.map((step) => {
                const isLast = step.targetFen === activeFen;
                return (
                  <Fragment key={`${step.parentFen}-${step.edge.uci}`}>
                    <span className="text-neutral-600">›</span>
                    <button
                      type="button"
                      data-active-node={isLast ? 'true' : undefined}
                      onClick={() => handleSelectPosition(step.targetFen, step.edge, step.parentFen)}
                      className={clsx(
                        'inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono transition',
                        isLast
                          ? 'bg-violet-500/25 font-semibold text-white ring-1 ring-violet-400/50'
                          : 'text-neutral-300 hover:bg-white/10',
                      )}
                    >
                      <span>{step.moveLabel}</span>
                    </button>
                  </Fragment>
                );
              })}
            </nav>

            {/* Immediate Outgoing Candidates + up to 3-Ply Lookahead */}
            {candidates.length === 0 ? (
              <p className="rounded-xl bg-neutral-950/50 p-3 text-xs text-neutral-400">
                End of recorded repertoire line. Click a breadcrumb above or switch to Study Notation to view the full tree.
              </p>
            ) : (
              <ul
                role="tree"
                aria-label="Repertoire Variations"
                data-testid="context-candidates"
                className="space-y-1.5"
              >
                {candidates.map((row) => renderContextRow(row, 0))}
              </ul>
            )}

            {/* Deep Transposition Hotspots outside the 3-ply lookahead window */}
            {offBranchTranspositions.length > 0 && (
              <div
                data-testid="context-transpositions"
                className="space-y-1.5 rounded-xl bg-neutral-950/60 p-2.5 text-xs ring-1 ring-purple-400/20"
              >
                <div className="text-[11px] font-medium text-purple-200">
                  Transpositions in Repertoire
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {offBranchTranspositions.slice(0, 6).map((t) => (
                    <button
                      key={t.key}
                      type="button"
                      onClick={() => handleSelectPosition(t.edge.nextFen, t.edge, t.parentFen)}
                      className="inline-flex items-center gap-1 rounded-lg bg-purple-500/15 px-2 py-1 font-mono text-[11px] text-purple-100 ring-1 ring-purple-400/40 hover:bg-purple-500/25"
                    >
                      <span>{t.moveLabel}</span>
                      <span
                        data-testid="transposition-badge"
                        className="rounded-full bg-purple-500/30 px-1.5 py-0.5 text-[9px] font-semibold"
                      >
                        Transposition ×{t.incomingCount}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : (
          /* Mode B: Compact 2-Column Study Notation + Collapsible Inline Sidelines */
          <div role="tree" aria-label="Repertoire Variations" className="space-y-2">
            <table
              data-testid="study-notation-table"
              className="w-full border-collapse text-left text-xs"
            >
              <thead>
                <tr className="border-b border-white/10 text-[10px] uppercase tracking-wide text-neutral-400">
                  <th className="w-9 px-1.5 py-1">#</th>
                  <th className="w-1/2 px-1.5 py-1">White</th>
                  <th className="w-1/2 px-1.5 py-1">Black</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {studyPairs.map((pair) => {
                  const sidelines = [...pair.whiteSidelines, ...pair.blackSidelines];
                  const whiteEditId = pair.white
                    ? `${pair.white.parentFen}::${pair.white.edge.uci}`
                    : null;
                  const blackEditId = pair.black
                    ? `${pair.black.parentFen}::${pair.black.edge.uci}`
                    : null;
                  const editingRow =
                    editingEdgeKey && editingEdgeKey === whiteEditId
                      ? pair.white
                      : editingEdgeKey && editingEdgeKey === blackEditId
                        ? pair.black
                        : undefined;
                  const editingSidelineMove =
                    !editingRow && editingEdgeKey
                      ? sidelines
                          .flatMap((s) => s.moves)
                          .find((m) => `${m.parentFen}::${m.edge.uci}` === editingEdgeKey)
                      : undefined;
                  const targetEditing = editingRow ?? editingSidelineMove;

                  return (
                    <Fragment key={`turn-${pair.moveNumber}-${pair.white?.key ?? ''}-${pair.black?.key ?? ''}`}>
                      <tr className="hover:bg-white/[0.02]">
                        <td className="px-1.5 py-1.5 align-top font-mono text-[11px] font-semibold text-neutral-400">
                          {pair.moveNumber}.
                        </td>
                        {renderStudyMainCell(pair.white, '…')}
                        {renderStudyMainCell(pair.black, '')}
                      </tr>

                      {sidelines.length > 0 && (
                        <tr>
                          <td colSpan={3} className="px-2 pb-2 pt-0.5">
                            <div className="space-y-1 border-l-2 border-violet-400/30 pl-2">
                              {sidelines.map((block) => renderSidelineBlock(block))}
                            </div>
                          </td>
                        </tr>
                      )}

                      {targetEditing && (
                        <tr>
                          <td colSpan={3} className="px-1 pb-2">
                            <EdgeAnnotationEditor
                              edge={targetEditing.edge}
                              onCancel={() => setEditingEdge(null)}
                              onSave={(commentText, calText, cslText) => {
                                const updated = updateRepertoireEdgeAnnotation(
                                  repertoire,
                                  targetEditing.parentFen,
                                  targetEditing.edge.uci,
                                  commentText,
                                  calText,
                                  cslText,
                                );
                                onRepertoireChange?.(updated);
                                setEditingEdge(null);
                              }}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
        </>
      )}
    </section>
  );
}

export default VariationTree;
