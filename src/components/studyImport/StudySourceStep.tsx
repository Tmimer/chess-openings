import { useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { clsx } from 'clsx';
import {
  AlertTriangle,
  BookOpen,
  Clock,
  FileUp,
  Link2,
  Loader2,
  Plus,
  Sparkles,
  Upload,
} from 'lucide-react';
import type { Repertoire } from '../../core/types';
import type { PresetLichessStudy, Side } from '../../types/contracts';
import { extractStudyId, PRESET_LICHESS_STUDIES } from '../../hooks/useStudyImporter';

export const NEW_STUDY_REPERTOIRE_ID = '__new_study_repertoire__';

export interface StudySourceStepProps {
  repertoires: Repertoire[];
  targetRepertoireId: string;
  onTargetRepertoireIdChange: (id: string) => void;
  newRepertoireName: string;
  onNewRepertoireNameChange: (name: string) => void;
  repertoireSide: Side;
  onRepertoireSideChange: (side: Side) => void;
  loading: boolean;
  error: string | null;
  cooldownSec: number;
  onFetchStudy: (urlOrId: string, preset?: PresetLichessStudy) => void;
  onParseRawPgn: (pgn: string, label?: string) => void;
}

export function StudySourceStep({
  repertoires,
  targetRepertoireId,
  onTargetRepertoireIdChange,
  newRepertoireName,
  onNewRepertoireNameChange,
  repertoireSide,
  onRepertoireSideChange,
  loading,
  error,
  cooldownSec,
  onFetchStudy,
  onParseRawPgn,
}: StudySourceStepProps) {
  const [studyInput, setStudyInput] = useState('');
  const [rawPgn, setRawPgn] = useState('');
  const [sourceTab, setSourceTab] = useState<'url' | 'pgn'>('url');
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [loadingPresetId, setLoadingPresetId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const detectedId = extractStudyId(studyInput);
  const isCreatingNew = targetRepertoireId === NEW_STUDY_REPERTOIRE_ID;
  const selectedExisting = repertoires.find((r) => r.id === targetRepertoireId);

  const whitePresets = PRESET_LICHESS_STUDIES.filter((p) => p.side === 'white');
  const blackPresets = PRESET_LICHESS_STUDIES.filter((p) => p.side === 'black');

  const handlePresetClick = (preset: PresetLichessStudy) => {
    setLoadingPresetId(preset.id);
    setStudyInput(preset.url);
    if (isCreatingNew) {
      if (!newRepertoireName.trim()) {
        onNewRepertoireNameChange(preset.openingGroup);
      }
      onRepertoireSideChange(preset.side);
    }
    onFetchStudy(preset.id, preset);
  };

  const handleFileLoad = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setRawPgn(text);
    setSourceTab('pgn');
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFile(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void handleFileLoad(file);
  };

  const renderPresetCard = (preset: PresetLichessStudy) => {
    const busy = loading && loadingPresetId === preset.id;
    return (
      <button
        key={preset.id}
        type="button"
        disabled={loading}
        data-testid={`study-preset-${preset.id}`}
        onClick={() => handlePresetClick(preset)}
        className={clsx(
          'group flex flex-col justify-between gap-1.5 rounded-xl bg-neutral-950/90 p-3 text-left ring-1 ring-white/10 transition',
          'hover:bg-neutral-900 hover:ring-violet-400/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400',
          'disabled:cursor-wait disabled:opacity-60',
        )}
      >
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-[10px] font-semibold uppercase tracking-wider text-violet-300">
              {preset.openingGroup}
            </span>
            <span className="shrink-0 rounded bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-neutral-400 group-hover:text-neutral-200">
              {preset.id}
            </span>
          </div>
          <div className="text-xs font-semibold leading-snug text-neutral-100 group-hover:text-white">
            {preset.label}
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 pt-0.5 text-[11px] text-neutral-400">
          <span className="truncate">{preset.notes}</span>
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-violet-300" aria-hidden="true" />
          ) : (
            <span className="shrink-0 font-medium text-violet-300 opacity-80 group-hover:opacity-100">
              Load →
            </span>
          )}
        </div>
      </button>
    );
  };

  return (
    <div className="space-y-5" data-testid="study-source-step">
      {/* Target Repertoire Configuration */}
      <section
        aria-label="Target Repertoire"
        className="rounded-xl bg-neutral-950/80 p-3.5 ring-1 ring-white/10"
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-xs font-semibold uppercase tracking-wide text-neutral-300">
            Target Repertoire
          </span>
          <span className="text-[11px] text-neutral-400">
            Existing FSRS review schedules are always preserved
          </span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
          <label className="block sm:col-span-6">
            <span className="mb-1 block text-[11px] text-neutral-400">Destination</span>
            <select
              aria-label="Target Repertoire"
              data-testid="study-target-repertoire-select"
              value={targetRepertoireId}
              onChange={(e) => {
                const val = e.target.value;
                onTargetRepertoireIdChange(val);
                const found = repertoires.find((r) => r.id === val);
                if (found) {
                  onRepertoireSideChange(found.color === 'w' ? 'white' : 'black');
                }
              }}
              className="w-full rounded-lg bg-neutral-900 px-3 py-2 text-xs font-medium text-neutral-100 ring-1 ring-white/15 focus:outline-none focus:ring-2 focus:ring-violet-400"
            >
              {repertoires.map((rep) => (
                <option key={rep.id} value={rep.id}>
                  Merge into: {rep.name} ({rep.color === 'w' ? 'White' : 'Black'})
                </option>
              ))}
              <option value={NEW_STUDY_REPERTOIRE_ID}>+ Create New Repertoire…</option>
            </select>
          </label>

          {isCreatingNew ? (
            <>
              <label className="block sm:col-span-4">
                <span className="mb-1 block text-[11px] text-neutral-400">New Repertoire Name</span>
                <input
                  type="text"
                  data-testid="study-new-rep-name-input"
                  value={newRepertoireName}
                  onChange={(e) => onNewRepertoireNameChange(e.target.value)}
                  placeholder="e.g. Scotch Gambit"
                  className="w-full rounded-lg bg-neutral-900 px-3 py-2 text-xs text-neutral-100 ring-1 ring-white/15 placeholder:text-neutral-500 focus:outline-none focus:ring-2 focus:ring-violet-400"
                />
              </label>

              <div className="sm:col-span-2">
                <span className="mb-1 block text-[11px] text-neutral-400">Side</span>
                <div
                  role="group"
                  aria-label="New Repertoire Side"
                  className="grid grid-cols-2 gap-1 rounded-lg bg-neutral-900 p-0.5 ring-1 ring-white/15"
                >
                  {(['white', 'black'] as const).map((s) => (
                    <button
                      key={s}
                      type="button"
                      data-testid={`study-side-${s}`}
                      aria-pressed={repertoireSide === s}
                      onClick={() => onRepertoireSideChange(s)}
                      className={clsx(
                        'rounded-md py-1.5 text-[11px] font-semibold capitalize transition',
                        repertoireSide === s
                          ? s === 'white'
                            ? 'bg-neutral-100 text-neutral-950'
                            : 'bg-violet-600 text-white'
                          : 'text-neutral-400 hover:text-white',
                      )}
                    >
                      {s === 'white' ? 'W' : 'B'}
                    </button>
                  ))}
                </div>
              </div>
            </>
          ) : (
            <div className="flex items-end sm:col-span-6">
              <div className="flex w-full items-center justify-between rounded-lg bg-neutral-900/70 px-3 py-2 text-xs text-neutral-300 ring-1 ring-white/10">
                <span>
                  Merging as{' '}
                  <strong className="text-white">
                    {selectedExisting?.color === 'b' ? 'Black' : 'White'}
                  </strong>{' '}
                  · {Object.keys(selectedExisting?.nodes ?? {}).length} existing nodes
                </span>
                <button
                  type="button"
                  onClick={() => onTargetRepertoireIdChange(NEW_STUDY_REPERTOIRE_ID)}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-violet-300 hover:text-violet-200"
                >
                  <Plus className="h-3 w-3" aria-hidden="true" />
                  New instead
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Cooldown / Error Banners */}
      {cooldownSec > 0 && (
        <div
          role="status"
          data-testid="study-rate-limit-banner"
          className="flex items-center gap-2 rounded-xl bg-amber-950/50 px-3.5 py-2.5 text-xs text-amber-200 ring-1 ring-amber-400/40"
        >
          <Clock className="h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
          <span>
            Lichess API 429 cooldown active — retry network fetch in{' '}
            <strong className="font-mono">{cooldownSec}s</strong>, or paste PGN directly below.
          </span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          data-testid="study-import-error"
          className="flex items-start gap-2 rounded-xl bg-red-950/60 px-3.5 py-2.5 text-xs text-red-200 ring-1 ring-red-400/40"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {/* Source Input Switcher: Lichess Study URL/ID vs Paste/Drop PGN */}
      <section className="space-y-3 rounded-xl bg-neutral-950/80 p-3.5 ring-1 ring-white/10">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            role="tablist"
            aria-label="Study source type"
            className="inline-flex rounded-lg bg-neutral-900 p-0.5 ring-1 ring-white/10"
          >
            <button
              type="button"
              role="tab"
              data-testid="source-tab-url"
              aria-selected={sourceTab === 'url'}
              onClick={() => setSourceTab('url')}
              className={clsx(
                'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition',
                sourceTab === 'url'
                  ? 'bg-violet-600 text-white'
                  : 'text-neutral-400 hover:text-neutral-200',
              )}
            >
              <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Lichess Study URL / ID</span>
            </button>
            <button
              type="button"
              role="tab"
              data-testid="source-tab-pgn"
              aria-selected={sourceTab === 'pgn'}
              onClick={() => setSourceTab('pgn')}
              className={clsx(
                'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition',
                sourceTab === 'pgn'
                  ? 'bg-violet-600 text-white'
                  : 'text-neutral-400 hover:text-neutral-200',
              )}
            >
              <FileUp className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Paste PGN / Drop .pgn</span>
            </button>
          </div>
          {sourceTab === 'url' && detectedId && (
            <span
              data-testid="detected-study-id"
              className="rounded bg-emerald-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-300 ring-1 ring-emerald-400/40"
            >
              Study ID: {detectedId}
            </span>
          )}
        </div>

        {sourceTab === 'url' ? (
          <form
            className="flex flex-col gap-2 sm:flex-row"
            onSubmit={(e) => {
              e.preventDefault();
              setLoadingPresetId(null);
              onFetchStudy(studyInput);
            }}
          >
            <input
              type="text"
              data-testid="study-url-input"
              aria-label="Lichess Study URL or 8-character Study ID"
              value={studyInput}
              onChange={(e) => setStudyInput(e.target.value)}
              placeholder="https://lichess.org/study/dfohWgXs  or  dfohWgXs"
              className="min-w-0 flex-1 rounded-lg bg-neutral-900 px-3 py-2 font-mono text-xs text-neutral-100 ring-1 ring-white/15 placeholder:text-neutral-500 focus:outline-none focus:ring-2 focus:ring-violet-400"
            />
            <button
              type="submit"
              data-testid="fetch-study-btn"
              disabled={loading || !studyInput.trim() || cooldownSec > 0}
              className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {loading && !loadingPresetId ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{loading && !loadingPresetId ? 'Fetching…' : 'Fetch Chapters'}</span>
            </button>
          </form>
        ) : (
          <div className="space-y-2.5">
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDraggingFile(true);
              }}
              onDragLeave={() => setIsDraggingFile(false)}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              data-testid="pgn-dropzone"
              className={clsx(
                'flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-dashed px-3.5 py-2.5 text-xs transition',
                isDraggingFile
                  ? 'border-violet-400 bg-violet-500/15 text-violet-100'
                  : 'border-white/15 bg-neutral-900/70 text-neutral-300 hover:border-violet-400/50 hover:bg-neutral-900',
              )}
            >
              <div className="flex items-center gap-2">
                <Upload className="h-4 w-4 text-violet-300" aria-hidden="true" />
                <span>Drop a multi-chapter `.pgn` export here, or click to browse</span>
              </div>
              <span className="shrink-0 rounded bg-white/10 px-2 py-0.5 text-[11px] font-medium text-neutral-200">
                Choose .pgn
              </span>
              <input
                ref={fileInputRef}
                type="file"
                accept=".pgn,text/plain,application/x-chess-pgn"
                className="hidden"
                data-testid="pgn-file-input"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleFileLoad(file);
                  e.target.value = '';
                }}
              />
            </div>

            <textarea
              rows={5}
              data-testid="study-raw-pgn-textarea"
              aria-label="Raw Study PGN"
              value={rawPgn}
              onChange={(e) => setRawPgn(e.target.value)}
              placeholder='[Event "Study: Ch 1 Main Line"]&#10;1. e4 c5 2. d4 cxd4 3. c3 { [%cal Gc3d4] Sharp gambit } *'
              className="w-full rounded-lg bg-neutral-900 p-3 font-mono text-xs text-neutral-100 ring-1 ring-white/15 placeholder:text-neutral-500 focus:outline-none focus:ring-2 focus:ring-violet-400"
            />

            <div className="flex justify-end">
              <button
                type="button"
                data-testid="parse-raw-pgn-btn"
                disabled={!rawPgn.trim()}
                onClick={() => onParseRawPgn(rawPgn, 'pasted-study')}
                className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Parse &amp; Triage Chapters</span>
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Quick Presets Grid (All 9 Studies grouped by White / Black) */}
      <section aria-label="Quick Preset Lichess Studies" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-300">
            Quick Presets ({PRESET_LICHESS_STUDIES.length} Curated Studies)
          </h3>
          <span className="text-[11px] text-neutral-500">1-click fetch &amp; triage</span>
        </div>

        <div className="space-y-3">
          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-neutral-300">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-neutral-100 ring-1 ring-white/30" />
              <span>White Repertoires ({whitePresets.length})</span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {whitePresets.map(renderPresetCard)}
            </div>
          </div>

          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-neutral-300">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-neutral-800 ring-1 ring-white/40" />
              <span>Black Repertoires ({blackPresets.length})</span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {blackPresets.map(renderPresetCard)}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
