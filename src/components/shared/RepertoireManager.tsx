import { useState } from 'react';
import { clsx } from 'clsx';
import { Pencil, Plus, Trash2, X } from 'lucide-react';
import type { Color, Repertoire } from '../../core/types';
import { useInlinePanel } from '../../hooks/useInlinePanel';

export interface RepertoireManagerProps {
  active: Repertoire;
  repertoireCount: number;
  onCreate: (name: string, color: Color) => void;
  onRename: (name: string) => void;
  onDelete: () => void;
  onClose: () => void;
}

/** Create a blank repertoire, rename the active one, or delete it (with an explicit confirmation step). */
export function RepertoireManager({
  active,
  repertoireCount,
  onCreate,
  onRename,
  onDelete,
  onClose,
}: RepertoireManagerProps) {
  const panelRef = useInlinePanel<HTMLElement>(onClose);
  const [renameDraft, setRenameDraft] = useState<{ id: string; value: string } | null>(null);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState<Color>('w');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const renameValue = renameDraft?.id === active.id ? renameDraft.value : active.name;
  const confirmingDelete = confirmDeleteId === active.id;
  const canDelete = repertoireCount > 1;
  const positions = Object.keys(active.nodes).length;

  const submitRename = () => {
    const trimmed = renameValue.trim();
    if (trimmed && trimmed !== active.name) onRename(trimmed);
    setRenameDraft(null);
  };

  const submitCreate = () => {
    onCreate(newName, newColor);
    setNewName('');
  };

  return (
    <section
      ref={panelRef}
      aria-label="Manage Repertoires"
      data-testid="repertoire-manager"
      className="mx-auto max-w-[1600px] scroll-mt-32 lg:scroll-mt-16 border-b border-white/10 bg-neutral-900/90 p-4 lg:px-6"
    >
      <div className="flex items-center justify-between pb-3">
        <h2 className="text-sm font-semibold">Manage Repertoires</h2>
        <button
          type="button"
          aria-label="Close Repertoire Manager"
          onClick={onClose}
          className="rounded-lg p-1 text-neutral-400 hover:bg-white/10 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* New blank repertoire */}
        <form
          className="space-y-2 rounded-xl bg-neutral-950 p-3.5 ring-1 ring-white/10"
          onSubmit={(e) => {
            e.preventDefault();
            submitCreate();
          }}
        >
          <span className="block text-xs font-medium text-neutral-300">New blank repertoire</span>
          <div className="flex gap-2">
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g. Caro-Kann"
              aria-label="New repertoire name"
              className="min-w-0 flex-1 rounded-lg bg-neutral-900 px-2.5 py-1.5 text-xs ring-1 ring-white/15"
            />
            <select
              value={newColor}
              onChange={(e) => setNewColor(e.target.value as Color)}
              aria-label="New repertoire color"
              className="rounded-lg bg-neutral-900 px-2 py-1.5 text-xs ring-1 ring-white/15"
            >
              <option value="w">White</option>
              <option value="b">Black</option>
            </select>
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              data-testid="create-repertoire-btn"
              className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-500"
            >
              <Plus className="h-3.5 w-3.5" />
              Create
            </button>
          </div>
          <p className="text-[11px] text-neutral-400">
            Starts from the initial position. Add moves by playing them in Sandbox Mode, importing a PGN, or using the
            Venom Builder.
          </p>
        </form>

        {/* Rename active */}
        <form
          className="space-y-2 rounded-xl bg-neutral-950 p-3.5 ring-1 ring-white/10"
          onSubmit={(e) => {
            e.preventDefault();
            submitRename();
          }}
        >
          <span className="block text-xs font-medium text-neutral-300">
            Rename &ldquo;{active.name}&rdquo; ({active.color === 'w' ? 'White' : 'Black'}, {positions} positions)
          </span>
          <input
            type="text"
            value={renameValue}
            onChange={(e) => setRenameDraft({ id: active.id, value: e.target.value })}
            aria-label="Repertoire name"
            className="w-full rounded-lg bg-neutral-900 px-2.5 py-1.5 text-xs ring-1 ring-white/15"
          />
          <div className="flex justify-end">
            <button
              type="submit"
              data-testid="rename-repertoire-btn"
              disabled={!renameValue.trim() || renameValue.trim() === active.name}
              className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-3 py-1.5 text-xs font-semibold hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Pencil className="h-3.5 w-3.5" />
              Rename
            </button>
          </div>
        </form>

        {/* Delete active */}
        <div className="space-y-2 rounded-xl bg-neutral-950 p-3.5 ring-1 ring-red-400/20">
          <span className="block text-xs font-medium text-neutral-300">Delete &ldquo;{active.name}&rdquo;</span>
          {!canDelete ? (
            <p className="text-[11px] text-neutral-400">You can&apos;t delete your only repertoire.</p>
          ) : confirmingDelete ? (
            <div role="alertdialog" aria-label="Confirm deleting repertoire" className="space-y-2">
              <p className="text-[11px] text-red-200">
                This permanently deletes {positions} positions and their review history from this browser. It
                can&apos;t be undone (export a JSON backup first if you might want it back).
              </p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(null)}
                  className="rounded-lg px-3 py-1.5 text-xs text-neutral-200 ring-1 ring-white/20 hover:bg-white/10"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  data-testid="confirm-delete-repertoire-btn"
                  onClick={() => {
                    setConfirmDeleteId(null);
                    onDelete();
                  }}
                  className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-500"
                >
                  Delete permanently
                </button>
              </div>
            </div>
          ) : (
            <div className="flex justify-end">
              <button
                type="button"
                data-testid="delete-repertoire-btn"
                onClick={() => setConfirmDeleteId(active.id)}
                className={clsx(
                  'inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-semibold ring-1',
                  'bg-red-600/20 text-red-100 ring-red-400/40 hover:bg-red-600/35',
                )}
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete…
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

export default RepertoireManager;
