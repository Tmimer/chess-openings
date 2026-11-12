import { useMemo, useState } from 'react';
import { clsx } from 'clsx';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileText,
  GitMerge,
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
  buildTreeModel,
  collectSubtreeTrainableNodes,
  formatAnnotationsToTags,
  getFsrsStatus,
  LETTER_BY_BRUSH,
  mergeImportedIntoRepertoire,
  summarizeFsrsCounts,
  updateRepertoireEdgeAnnotation,
} from './treeUtils';
import type { FsrsStatusInfo, TreeRow } from './treeUtils';

/* -------------------------------------------------------------------------- */
/* Props                                                                      */
/* -------------------------------------------------------------------------- */

export interface VariationTreeProps {
  repertoire: Repertoire;
  /** Currently focused/selected normalized FEN. */
  selectedFen?: NormalizedFen;
  /** Called when the user clicks/focuses any node in the tree. */
  onSelectNode?: (fen: NormalizedFen, edge?: RepertoireEdge, parentFen?: NormalizedFen) => void;
  /** Called when the user starts a drill from a node's subtree. */
  onDrillSubtree?: (nodes: RepertoireNode[], startFen: NormalizedFen) => void;
  /** Called when PGN import or inline comment/annotation editing updates the repertoire. */
  onRepertoireChange?: (repertoire: Repertoire) => void;
  /** Clock used for FSRS `Due` evaluation (defaults to `() => new Date()`). */
  now?: () => Date;
  className?: string;
}

/* -------------------------------------------------------------------------- */
/* Subcomponents                                                              */
/* -------------------------------------------------------------------------- */

function FsrsBadges({ status }: { status: FsrsStatusInfo }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1" data-testid="fsrs-badges">
      <span
        className={clsx(
          'rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ring-1',
          status.label === 'New' && 'bg-sky-500/15 text-sky-200 ring-sky-400/40',
          status.label === 'Learning' && 'bg-amber-500/15 text-amber-200 ring-amber-400/40',
          status.label === 'Review' && 'bg-emerald-500/15 text-emerald-200 ring-emerald-400/40',
        )}
      >
        {status.label}
      </span>
      {status.isDue && (
        <span className="rounded bg-red-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-red-200 ring-1 ring-red-400/40">
          Due
        </span>
      )}
      {status.isLapsed && (
        <span className="rounded bg-orange-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-orange-200 ring-1 ring-orange-400/40">
          Lapsed{status.lapses > 0 ? ` (${status.lapses})` : ''}
        </span>
      )}
      <span
        className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-neutral-300 ring-1 ring-white/10"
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
        .map((c) => `${LETTER_BY_BRUSH[(c.brush as ArrowBrush) in LETTER_BY_BRUSH ? (c.brush as ArrowBrush) : 'green']}${c.square}`)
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
/* Main Component                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Collapsible DAG Variation Tree explorer with Transposition Badges, FSRS indicators,
 * subtree drill triggers, PGN Import/Export, and inline comment/[%cal]/[%csl] editing.
 */
export function VariationTree({
  repertoire,
  selectedFen,
  onSelectNode,
  onDrillSubtree,
  onRepertoireChange,
  now = () => new Date(),
  className,
}: VariationTreeProps) {
  const [internalSelectedFen, setInternalSelectedFen] = useState<NormalizedFen>(repertoire.rootFen);
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set());
  const [editingEdge, setEditingEdge] = useState<{ repId: string; key: string } | null>(null);

  const [pgnOpen, setPgnOpen] = useState(false);
  const [importPgn, setImportPgn] = useState('');
  const [importNameDraft, setImportNameDraft] = useState<{ repId: string; value: string } | null>(null);
  const [importColorDraft, setImportColorDraft] = useState<{ repId: string; value: Color } | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [copiedPgn, setCopiedPgn] = useState(false);

  const importName = importNameDraft?.repId === repertoire.id ? importNameDraft.value : repertoire.name;
  const importColor = importColorDraft?.repId === repertoire.id ? importColorDraft.value : repertoire.color;
  const editingEdgeKey = editingEdge?.repId === repertoire.id ? editingEdge.key : null;

  const activeFen = selectedFen ?? internalSelectedFen;
  const nowDate = now();

  const { rows, incomingCounts, collapsibleKeys } = useMemo(
    () => buildTreeModel(repertoire),
    [repertoire],
  );

  const exportedPgn = useMemo(() => exportRepertoireToPgn(repertoire), [repertoire]);
  const fsrsSummary = useMemo(() => summarizeFsrsCounts(repertoire, nowDate), [repertoire, nowDate]);

  const rootNode = repertoire.nodes[repertoire.rootFen];
  const rootIncoming = incomingCounts.get(repertoire.rootFen) ?? 0;
  const rootFsrs = getFsrsStatus(rootNode?.card, nowDate);
  const rootTrainable = useMemo(
    () => collectSubtreeTrainableNodes(repertoire, repertoire.rootFen),
    [repertoire],
  );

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

  const handleExpandAll = () => setCollapsedKeys(new Set());
  const handleCollapseAll = () => setCollapsedKeys(new Set(collapsibleKeys));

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

  const renderRow = (row: TreeRow, depth: number) => {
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
          onClick={() => handleSelectPosition(row.edge.nextFen, row.edge, row.parentFen)}
          className={clsx(
            'group rounded-xl border px-2.5 py-2 transition cursor-pointer',
            isSelected
              ? 'border-violet-400/70 bg-violet-500/15'
              : 'border-white/5 bg-neutral-900/60 hover:border-white/15 hover:bg-neutral-900',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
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
                  {isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                </button>
              ) : (
                <span className="inline-block w-5" aria-hidden="true" />
              )}

              <span
                className={clsx(
                  'font-mono text-sm font-semibold',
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

              {row.isCycleRef && (
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-200">
                  Cycle ↩
                </span>
              )}

              {fsrs && <FsrsBadges status={fsrs} />}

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
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-neutral-300 hover:bg-white/10 hover:text-white"
              >
                <MessageSquarePlus className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Notes</span>
              </button>

              {onDrillSubtree && subtreeTrainable.length > 0 && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDrill(row.edge.nextFen);
                  }}
                  aria-label={`Drill subtree from ${row.edge.san}`}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/20 px-2 py-1 text-xs font-medium text-emerald-200 ring-1 ring-emerald-400/30 hover:bg-emerald-600/35"
                >
                  <Play className="h-3 w-3" />
                  <span>Drill</span>
                </button>
              )}
            </div>
          </div>

          {row.edge.comment && !isEditing && (
            <p className="mt-1 pl-6 text-xs italic text-neutral-300">{row.edge.comment}</p>
          )}

          {row.isTranspositionRef && (
            <p className="mt-1 pl-6 text-[11px] text-purple-300/80">
              Merged transposition — continuation expanded in primary branch
            </p>
          )}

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
            className={clsx(
              'mt-1.5 space-y-1.5 border-l border-white/10 pl-3',
              depth > 4 && 'pl-2',
            )}
          >
            {row.children.map((child) => renderRow(child, depth + 1))}
          </ul>
        )}
      </li>
    );
  };

  return (
    <section
      aria-label="Variation Tree Explorer"
      data-testid="variation-tree"
      className={clsx(
        'flex flex-col gap-3 rounded-2xl bg-neutral-900 p-4 text-neutral-100 ring-1 ring-white/10',
        className,
      )}
    >
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-white/10 pb-3">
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
            <span className="rounded bg-red-500/15 px-2 py-0.5 text-red-200">Due: {fsrsSummary.dueCount}</span>
            <span className="rounded bg-orange-500/15 px-2 py-0.5 text-orange-200">
              Lapsed: {fsrsSummary.lapsedCount}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={handleExpandAll}
            className="rounded-lg px-2.5 py-1.5 text-xs text-neutral-300 ring-1 ring-white/10 hover:bg-white/10"
          >
            Expand All
          </button>
          <button
            type="button"
            onClick={handleCollapseAll}
            className="rounded-lg px-2.5 py-1.5 text-xs text-neutral-300 ring-1 ring-white/10 hover:bg-white/10"
          >
            Collapse All
          </button>
          <button
            type="button"
            aria-expanded={pgnOpen}
            onClick={() => setPgnOpen((v) => !v)}
            className={clsx(
              'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold ring-1 transition',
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
          className="grid grid-cols-1 gap-4 rounded-xl bg-neutral-950 p-3.5 ring-1 ring-white/10 lg:grid-cols-2"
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

      <div
        role="button"
        tabIndex={0}
        data-testid="tree-root-node"
        onClick={() => handleSelectPosition(repertoire.rootFen)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleSelectPosition(repertoire.rootFen);
          }
        }}
        className={clsx(
          'flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs transition cursor-pointer',
          activeFen === repertoire.rootFen
            ? 'border-violet-400/70 bg-violet-500/15'
            : 'border-white/10 bg-neutral-950/70 hover:border-white/20',
        )}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-neutral-100">Root Position</span>
          <span className="font-mono text-[11px] text-neutral-400">{repertoire.rootFen}</span>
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

      {rows.length === 0 ? (
        <p className="rounded-xl bg-neutral-950/50 p-4 text-center text-xs text-neutral-400">
          No moves in this repertoire yet. Import a PGN or run the Auto-Builder to populate branches.
        </p>
      ) : (
        <ul role="tree" aria-label="Repertoire Variations" className="space-y-1.5">
          {rows.map((row) => renderRow(row, 0))}
        </ul>
      )}
    </section>
  );
}

export default VariationTree;
