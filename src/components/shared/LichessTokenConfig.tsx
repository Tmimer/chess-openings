import { useEffect, useState } from 'react';
import { clsx } from 'clsx';
import { AlertTriangle, Clock, ExternalLink, Eye, EyeOff, KeyRound, ShieldCheck, Sparkles } from 'lucide-react';
import {
  getLichessToken,
  LICHESS_OAUTH_CREATE_URL,
  LICHESS_TOKEN_CHANGE_EVENT,
  setLichessToken,
} from '../../core/lichessToken';
import {
  getLichessCooldownRemainingMs,
  LICHESS_RATE_LIMIT_EVENT,
} from '../../hooks/useStudyImporter';

export interface LichessTokenConfigProps {
  /** Use compact card spacing for modals and inline banners. */
  compact?: boolean;
  /** Highlight that HTTP 401 occurred from Lichess Explorer. */
  authErrorOccurred?: boolean;
  /** Highlight that Stockfish WASM MultiPV 3 + PersonalBook fallback is currently active. */
  fallbackActive?: boolean;
  /** Optional callback fired when user saves or clears a token. */
  onTokenSaved?: (token: string) => void;
  className?: string;
}

/**
 * Reusable Lichess personal API token (`lip_...`) input card + OAuth quick-create link.
 * Notes that zero OAuth scopes are required (Explorer only requires an authenticated user header).
 */
export function LichessTokenConfig({
  compact = false,
  authErrorOccurred = false,
  fallbackActive = false,
  onTokenSaved,
  className,
}: LichessTokenConfigProps) {
  const [savedToken, setSavedToken] = useState<string>(() => getLichessToken() ?? '');
  const [draft, setDraft] = useState<string>(() => getLichessToken() ?? '');
  const [revealed, setRevealed] = useState<boolean>(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [cooldownSec, setCooldownSec] = useState<number>(() =>
    Math.ceil(getLichessCooldownRemainingMs() / 1000),
  );

  useEffect(() => {
    const syncCooldown = () => {
      setCooldownSec(Math.ceil(getLichessCooldownRemainingMs() / 1000));
    };
    const timer = setInterval(syncCooldown, 1000);
    globalThis.addEventListener?.(LICHESS_RATE_LIMIT_EVENT, syncCooldown);
    return () => {
      clearInterval(timer);
      globalThis.removeEventListener?.(LICHESS_RATE_LIMIT_EVENT, syncCooldown);
    };
  }, []);

  useEffect(() => {
    const onTokenChange = () => {
      const next = getLichessToken() ?? '';
      setSavedToken(next);
      setDraft(next);
    };
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener(LICHESS_TOKEN_CHANGE_EVENT, onTokenChange);
      return () => {
        globalThis.removeEventListener(LICHESS_TOKEN_CHANGE_EVENT, onTokenChange);
      };
    }
    return undefined;
  }, []);

  const hasSavedToken = savedToken.length > 0;
  const isDirty = draft.trim() !== savedToken;

  const handleSave = () => {
    const stored = setLichessToken(draft);
    setSavedToken(stored);
    setDraft(stored);
    setStatusNote(stored ? 'Lichess token saved locally.' : 'Lichess token cleared.');
    onTokenSaved?.(stored);
  };

  const handleClear = () => {
    setLichessToken('');
    setSavedToken('');
    setDraft('');
    setStatusNote('Lichess token cleared.');
    onTokenSaved?.('');
  };

  return (
    <div
      data-testid="lichess-token-config"
      className={clsx(
        'rounded-xl ring-1 transition',
        authErrorOccurred || fallbackActive
          ? 'bg-amber-950/35 ring-amber-400/40'
          : hasSavedToken
            ? 'bg-emerald-950/25 ring-emerald-400/30'
            : 'bg-neutral-950/90 ring-sky-400/30',
        compact ? 'space-y-2 p-3' : 'space-y-2.5 p-3.5',
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2">
          <KeyRound
            className={clsx(
              'mt-0.5 h-4 w-4 shrink-0',
              authErrorOccurred || fallbackActive
                ? 'text-amber-300'
                : hasSavedToken
                  ? 'text-emerald-300'
                  : 'text-sky-300',
            )}
            aria-hidden="true"
          />
          <div className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-neutral-100">
                Lichess API Token (<code className="font-mono text-violet-200">lip_...</code>)
              </span>
              {hasSavedToken && !authErrorOccurred ? (
                <span
                  data-testid="lichess-auth-status-pill"
                  className="inline-flex items-center gap-1 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200 ring-1 ring-emerald-400/40"
                >
                  <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                  Authenticated
                </span>
              ) : (
                <span
                  data-testid="lichess-auth-status-pill"
                  className="inline-flex items-center gap-1 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200 ring-1 ring-amber-400/40"
                >
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  {authErrorOccurred ? 'Token Rejected (401)' : 'Missing Token — Explorer 401 Risk'}
                </span>
              )}
              {(authErrorOccurred || fallbackActive) && (
                <span
                  data-testid="lichess-fallback-badge"
                  className="inline-flex items-center gap-1 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200 ring-1 ring-amber-400/40"
                >
                  <Sparkles className="h-3 w-3" aria-hidden="true" />
                  Stockfish MultiPV 3 + Personal Book fallback active
                </span>
              )}
            </div>
            <p className="text-[11px] leading-relaxed text-neutral-300">
              {authErrorOccurred
                ? 'Lichess Explorer returned HTTP 401 (token missing or rejected). Using local Stockfish WASM + Personal Book fallback. Add a free token to restore live Lichess crowd stats:'
                : 'Lichess Opening Explorer requires a personal API token (March 2026 policy). Zero OAuth scopes are required — leave all checkboxes unchecked.'}
            </p>
          </div>
        </div>

        <a
          href={LICHESS_OAUTH_CREATE_URL}
          target="_blank"
          rel="noreferrer"
          data-testid="lichess-token-create-link"
          className="inline-flex shrink-0 items-center gap-1 rounded-md bg-sky-500/20 px-2.5 py-1 text-[11px] font-semibold text-sky-200 ring-1 ring-sky-400/40 transition hover:bg-sky-500/30"
        >
          <span>Create free token (0 scopes)</span>
          <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <input
            type={revealed ? 'text' : 'password'}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setStatusNote(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleSave();
              }
            }}
            placeholder="Paste your lip_... token"
            aria-label="Lichess API Token"
            data-testid="lichess-token-input"
            autoComplete="off"
            spellCheck={false}
            className="w-full rounded-lg bg-neutral-900 py-1.5 pr-12 pl-3 font-mono lg:pr-8 text-xs text-neutral-100 ring-1 ring-white/15 placeholder:text-neutral-400 focus:ring-2 focus:ring-sky-400 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => setRevealed((r) => !r)}
            aria-label={revealed ? 'Hide Lichess API token' : 'Show Lichess API token'}
            className="absolute top-1/2 right-0.5 -translate-y-1/2 rounded p-0.5 lg:right-2 text-neutral-400 hover:text-white"
          >
            {revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="save-lichess-token-btn"
            disabled={!isDirty && hasSavedToken}
            onClick={handleSave}
            className="inline-flex items-center justify-center rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Save Token
          </button>
          {hasSavedToken && (
            <button
              type="button"
              data-testid="clear-lichess-token-btn"
              onClick={handleClear}
              className="inline-flex items-center justify-center rounded-lg bg-white/10 px-2.5 py-1.5 text-xs font-medium text-neutral-200 hover:bg-white/20"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {cooldownSec > 0 && (
        <div
          role="status"
          data-testid="lichess-429-banner"
          className="flex items-center gap-2 rounded-lg bg-amber-950/60 px-2.5 py-1.5 text-[11px] font-medium text-amber-200 ring-1 ring-amber-400/40"
        >
          <Clock className="h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden="true" />
          <span>
            Lichess HTTP 429 rate-limit cooldown active — resuming in{' '}
            <strong className="font-mono">{cooldownSec}s</strong>
          </span>
        </div>
      )}

      {statusNote && (
        <p data-testid="lichess-token-status" className="text-[11px] font-medium text-emerald-300">
          {statusNote}
        </p>
      )}
    </div>
  );
}
