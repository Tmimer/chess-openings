/**
 * Helpers for persisting, reading, and attaching a Lichess personal API token
 * (`Authorization: Bearer <token>`) required by `explorer.lichess.ovh` since March 2026.
 */

export const LICHESS_TOKEN_STORAGE_KEY = 'venomrep_lichess_token';
export const LICHESS_TOKEN_CLEARED_KEY = 'venomrep_lichess_token_cleared';
export const LICHESS_OAUTH_CREATE_URL = 'https://lichess.org/account/oauth/token/create';
export const LICHESS_TOKEN_CHANGE_EVENT = 'venomrep:lichess-token-change';

/** Thrown when Lichess returns HTTP 401 Unauthorized (missing or invalid API token). */
export class LichessAuthError extends Error {
  readonly status = 401;
  readonly code = 'LICHESS_401' as const;

  constructor(
    message = 'Lichess Explorer returned HTTP 401 Unauthorized. Add a personal API token (no scopes needed) or continue with local Stockfish + Personal Book fallback.',
  ) {
    super(message);
    this.name = 'LichessAuthError';
  }
}

/** Narrow unknown errors that represent a Lichess HTTP 401 authentication failure. */
export function isLichessAuthError(err: unknown): boolean {
  if (err instanceof LichessAuthError) return true;
  if (typeof err === 'object' && err !== null && 'status' in err) {
    if ((err as { status?: unknown }).status === 401) return true;
  }
  if (err instanceof Error) {
    return /\b401\b|LichessAuthError|unauthorized/i.test(err.message);
  }
  return false;
}

/** Read optional `VITE_LICHESS_TOKEN` from Vite build/runtime environment if defined. */
export function getEnvLichessToken(): string | undefined {
  try {
    const env = (import.meta as { env?: Record<string, string | undefined> }).env;
    const raw = env?.VITE_LICHESS_TOKEN;
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function resolveStorage(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): Pick<Storage, 'getItem'> | undefined {
  if (storage) return storage;
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      return globalThis.localStorage;
    }
  } catch {
    // Ignore storage access errors in restricted frames
  }
  return undefined;
}

/**
 * Resolve the active Lichess API token from:
 *  1. `explicitToken` override
 *  2. `localStorage.getItem('venomrep_lichess_token')`
 *  3. `import.meta.env.VITE_LICHESS_TOKEN`
 */
export function getLichessToken(
  explicitToken?: string | null,
  storage?: Pick<Storage, 'getItem'> | null,
): string | undefined {
  const direct = typeof explicitToken === 'string' ? explicitToken.trim() : '';
  if (direct.length > 0) return direct;

  try {
    const store = storage ?? resolveStorage(null);
    const stored = store?.getItem(LICHESS_TOKEN_STORAGE_KEY);
    const trimmed = typeof stored === 'string' ? stored.trim() : '';
    if (trimmed.length > 0) return trimmed;
  } catch {
    // Ignore storage errors
  }

  return getEnvLichessToken();
}

/** Whether the user explicitly cleared their Lichess token locally (pending sync to server). */
export function isLichessTokenClearedPending(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const store = storage ?? resolveStorage(null);
    return store?.getItem(LICHESS_TOKEN_CLEARED_KEY) === '1';
  } catch {
    return false;
  }
}

/** Clear the pending token-clear marker once it has been synced to the server. */
export function clearLichessTokenClearedFlag(
  storage?: (Pick<Storage, 'setItem'> & Partial<Pick<Storage, 'removeItem'>>) | null,
): void {
  try {
    const store =
      storage ??
      (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : undefined);
    if (!store) return;
    if (typeof store.removeItem === 'function') store.removeItem(LICHESS_TOKEN_CLEARED_KEY);
    else store.setItem(LICHESS_TOKEN_CLEARED_KEY, '');
  } catch {
    // Ignore storage errors
  }
}

/** Persist or clear `venomrep_lichess_token` in localStorage and broadcast change notification. */
export function setLichessToken(
  token: string | null | undefined,
  storage?: (Pick<Storage, 'setItem'> & Partial<Pick<Storage, 'removeItem'>>) | null,
): string {
  const trimmed = typeof token === 'string' ? token.trim() : '';
  try {
    const store =
      storage ??
      (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : undefined);
    if (store) {
      if (trimmed.length > 0) {
        store.setItem(LICHESS_TOKEN_STORAGE_KEY, trimmed);
        if (typeof store.removeItem === 'function') store.removeItem(LICHESS_TOKEN_CLEARED_KEY);
        else store.setItem(LICHESS_TOKEN_CLEARED_KEY, '');
      } else {
        if (typeof store.removeItem === 'function') {
          store.removeItem(LICHESS_TOKEN_STORAGE_KEY);
        } else {
          store.setItem(LICHESS_TOKEN_STORAGE_KEY, '');
        }
        store.setItem(LICHESS_TOKEN_CLEARED_KEY, '1');
      }
    }
  } catch {
    // Ignore storage errors
  }

  try {
    if (typeof globalThis.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      globalThis.dispatchEvent(new CustomEvent(LICHESS_TOKEN_CHANGE_EVENT, { detail: trimmed }));
    }
  } catch {
    // Ignore event dispatch errors
  }

  return trimmed;
}

/** Build fetch headers including `Authorization: Bearer <token>` when a Lichess token exists. */
export function buildLichessAuthHeaders(
  explicitToken?: string | null,
  storage?: Pick<Storage, 'getItem'> | null,
  baseHeaders: Record<string, string> = {},
): Record<string, string> {
  const token = getLichessToken(explicitToken, storage);
  if (!token) {
    return { ...baseHeaders };
  }
  return {
    ...baseHeaders,
    Authorization: `Bearer ${token}`,
  };
}
