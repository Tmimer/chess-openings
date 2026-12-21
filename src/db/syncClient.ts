/**
 * Client-side sync (`POST /api/sync`) and offline JSON backup/restore.
 */
import {
  clearLichessTokenClearedFlag,
  getLichessToken,
  isLichessTokenClearedPending,
  setLichessToken,
} from '../core/lichessToken';
import type {
  Color,
  PersonalBook,
  Repertoire,
  RepertoireEdge,
  RepertoireNode,
  SyncPayload,
} from '../core/types';
import {
  VenomRepDB,
  db,
  getAllPersonalBooks,
  getAllRepertoires,
  getDeletedRepertoires,
  saveRepertoires,
} from './dexie';

export const LAST_SYNCED_AT_KEY = 'venomrep:lastSyncedAt';
export const BACKUP_FORMAT_VERSION = 1;

export interface BackupPayload {
  version: number;
  exportedAt: string;
  syncedAt: number;
  repertoires: Repertoire[];
  personalBooks?: PersonalBook[];
}

export interface SyncOptions {
  /** Custom `fetch` implementation (defaults to `globalThis.fetch`). */
  fetchFn?: typeof fetch;
  /** Target Dexie instance (defaults to shared `db`). */
  database?: VenomRepDB;
  /** Storage implementation for `lastSyncedAt` (defaults to `globalThis.localStorage`). */
  storage?: Pick<Storage, 'getItem' | 'setItem'>;
}

export interface ImportBackupOptions {
  /** Target Dexie instance (defaults to shared `db`). */
  database?: VenomRepDB;
  /** When true, clears existing repertoires before inserting the backup. Defaults to false (upsert). */
  replaceExisting?: boolean;
}

function defaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | undefined {
  return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : undefined;
}

/** Read the persisted `lastSyncedAt` epoch-ms timestamp from storage, or `null` if never synced. */
export function getLastSyncedAt(
  storage: Pick<Storage, 'getItem'> | undefined = defaultStorage(),
): number | null {
  if (!storage) return null;
  const raw = storage.getItem(LAST_SYNCED_AT_KEY);
  if (raw === null) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Merge two `PersonalBook` instances sharing the same `id`: the whole copy with the higher
 * `(totalGamesIndexed, lastSyncedTimestampMs)` wins, including its `sealedArchiveMonths`. Months sealed only in
 * the other copy stay open: their games are not in the winning one, and sealed months are never fetched again.
 */
export function mergePersonalBooks(a: PersonalBook, b: PersonalBook): PersonalBook {
  const aGames = Number(a.totalGamesIndexed ?? 0);
  const bGames = Number(b.totalGamesIndexed ?? 0);
  const aTs = Number(a.lastSyncedTimestampMs ?? 0);
  const bTs = Number(b.lastSyncedTimestampMs ?? 0);

  let winner: PersonalBook;
  if (aGames !== bGames) {
    winner = aGames > bGames ? a : b;
  } else if (aTs !== bTs) {
    winner = aTs > bTs ? a : b;
  } else {
    winner = JSON.stringify(a) >= JSON.stringify(b) ? a : b;
  }

  return {
    ...winner,
    sealedArchiveMonths: [...new Set(winner.sealedArchiveMonths ?? [])].sort(),
    nodes: { ...winner.nodes },
  };
}

/**
 * Push all local repertoires and personalBooks to `POST /api/sync`, persist the
 * server-merged repertoires and personalBooks back into Dexie, save `lastSyncedAt`
 * in `localStorage`, and return the merged `SyncPayload`.
 *
 * Anything changed on this device while the request was running (a graded card, an edit, a deletion) is newer
 * than the server's answer: it stays as it is and goes out with the next sync.
 */
export async function syncWithServer(
  apiBaseUrl = '',
  options: SyncOptions = {},
): Promise<SyncPayload> {
  const database = options.database ?? db;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const storage = options.storage ?? defaultStorage();

  if (typeof fetchFn !== 'function') {
    throw new Error('Fetch API is unavailable in this environment');
  }

  const [localRepertoires, localPersonalBooks, localDeleted] = await Promise.all([
    getAllRepertoires(database),
    getAllPersonalBooks(database),
    getDeletedRepertoires(database),
  ]);
  const localToken = getLichessToken(undefined, storage);
  const tokenCleared = !localToken && isLichessTokenClearedPending(storage);
  const outgoing: SyncPayload = {
    repertoires: localRepertoires,
    ...(localPersonalBooks.length > 0 ? { personalBooks: localPersonalBooks } : {}),
    ...(localToken ? { lichessToken: localToken } : tokenCleared ? { lichessToken: '' } : {}),
    ...(Object.keys(localDeleted).length > 0 ? { deletedRepertoires: localDeleted } : {}),
    syncedAt: getLastSyncedAt(storage) ?? 0,
  };

  const base = apiBaseUrl.trim().replace(/\/+$/, '');
  const url = `${base}/api/sync`;

  const response = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(outgoing),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(
      `Sync failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
    );
  }

  const merged = (await response.json()) as SyncPayload;
  if (
    !isRecord(merged) ||
    !Array.isArray(merged.repertoires) ||
    typeof merged.syncedAt !== 'number' ||
    !Number.isFinite(merged.syncedAt)
  ) {
    throw new Error('Invalid SyncPayload returned from server');
  }

  const validatedRepertoires = merged.repertoires.map((item, idx) =>
    validateRepertoire(item, `server repertoires[${idx}]`),
  );

  const remotePersonalBooks = Array.isArray(merged.personalBooks)
    ? merged.personalBooks.map((item, idx) =>
        validatePersonalBook(item, `server personalBooks[${idx}]`),
      )
    : [];

  const mergedBooksById = new Map<string, PersonalBook>();
  for (const pb of [...localPersonalBooks, ...remotePersonalBooks]) {
    const existing = mergedBooksById.get(pb.id);
    mergedBooksById.set(pb.id, existing ? mergePersonalBooks(existing, pb) : mergePersonalBooks(pb, pb));
  }
  const mergedPersonalBooks = Array.from(mergedBooksById.values()).sort((a, b) =>
    a.id.localeCompare(b.id),
  );

  // Deletions known anywhere: ours plus the server's (latest time per id).
  const deletedRepertoires: Record<string, number> = { ...localDeleted };
  for (const [id, at] of Object.entries(validateDeletedMap(merged.deletedRepertoires))) {
    deletedRepertoires[id] = Math.max(deletedRepertoires[id] ?? 0, at);
  }
  // The server got every local repertoire; any it didn't send back was deleted on another device.
  const keptIds = new Set(validatedRepertoires.map((r) => r.id));
  const goneIds = localRepertoires
    .map((r) => r.id)
    .filter((id) => !keptIds.has(id) && deletedRepertoires[id] !== undefined);

  const finalRepertoires: Repertoire[] = [];
  const finalBooks: PersonalBook[] = [];
  await database.transaction(
    'rw',
    [database.repertoires, database.personalBooks, database.deletedRepertoires],
    async () => {
      const repertoires = changesDuringSync(localRepertoires, await getAllRepertoires(database));
      const books = changesDuringSync(localPersonalBooks, await getAllPersonalBooks(database));

      finalRepertoires.push(...repertoires.resolve(validatedRepertoires));
      finalBooks.push(...books.resolve(mergedPersonalBooks));
      await database.repertoires.bulkPut(finalRepertoires);
      await database.repertoires.bulkDelete(goneIds.filter((id) => !repertoires.touched(id)));
      await database.personalBooks.bulkPut(finalBooks);

      for (const [id, at] of Object.entries(await getDeletedRepertoires(database))) {
        deletedRepertoires[id] = Math.max(deletedRepertoires[id] ?? 0, at);
      }
      await database.deletedRepertoires.bulkPut(
        Object.entries(deletedRepertoires).map(([id, deletedAt]) => ({ id, deletedAt })),
      );
    },
  );

  if (storage) {
    storage.setItem(LAST_SYNCED_AT_KEY, String(merged.syncedAt));
  }

  if (tokenCleared) {
    clearLichessTokenClearedFlag(storage);
  }
  const syncedToken =
    typeof merged.lichessToken === 'string' && merged.lichessToken.trim().length > 0
      ? merged.lichessToken.trim()
      : undefined;
  if (syncedToken && syncedToken !== localToken) {
    setLichessToken(syncedToken, storage);
  }

  const result: SyncPayload = {
    ...merged,
    repertoires: finalRepertoires,
  };
  if (merged.personalBooks !== undefined || mergedPersonalBooks.length > 0) {
    result.personalBooks = finalBooks;
  }
  if (syncedToken) {
    result.lichessToken = syncedToken;
  }
  if (Object.keys(deletedRepertoires).length > 0) {
    result.deletedRepertoires = deletedRepertoires;
  } else {
    delete result.deletedRepertoires;
  }
  return result;
}

/** Compare the rows sent to the server with the rows stored now. */
function changesDuringSync<T extends { id: string }>(sent: T[], stored: T[]) {
  const before = new Map(sent.map((row) => [row.id, JSON.stringify(row)]));
  const now = new Map(stored.map((row) => [row.id, row]));
  const touched = (id: string): boolean => {
    const row = now.get(id);
    return (row ? JSON.stringify(row) : undefined) !== before.get(id);
  };
  return {
    touched,
    /** The server's rows, keeping local edits, deletions, and newly created rows made while sync ran. */
    resolve: (fromServer: T[]): T[] => {
      const resolved = fromServer.flatMap((row) => (touched(row.id) ? (now.get(row.id) ?? []) : [row]));
      const seen = new Set(resolved.map((row) => row.id));
      for (const [id, row] of now) {
        if (!before.has(id) && !seen.has(id)) {
          resolved.push(row);
        }
      }
      return resolved.sort((a, b) => a.id.localeCompare(b.id));
    },
  };
}

/** Keep only well-formed `id → epoch ms` entries of a server deletion map. */
function validateDeletedMap(raw: unknown): Record<string, number> {
  if (!isRecord(raw)) return {};
  const out: Record<string, number> = {};
  for (const [id, at] of Object.entries(raw)) {
    if (id.length > 0 && typeof at === 'number' && Number.isFinite(at)) out[id] = at;
  }
  return out;
}

/**
 * Serialize all local repertoires (and personalBooks if present) into a formatted JSON backup string.
 */
export async function exportBackupJson(database: VenomRepDB = db): Promise<string> {
  const [repertoires, personalBooks] = await Promise.all([
    getAllRepertoires(database),
    getAllPersonalBooks(database),
  ]);
  const backup: BackupPayload = {
    version: BACKUP_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    syncedAt: Date.now(),
    repertoires,
    ...(personalBooks.length > 0 ? { personalBooks } : {}),
  };
  return JSON.stringify(backup);
}

/**
 * Validate and restore repertoires (and optional personalBooks) from an exported backup JSON string
 * (or raw `SyncPayload` / `Repertoire[]`). Returns the restored repertoires.
 */
export async function importBackupJson(
  jsonString: string,
  options: ImportBackupOptions = {},
): Promise<Repertoire[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonString);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid backup JSON: ${msg}`);
  }

  const rawList = extractRepertoireList(parsed);
  const repertoires = rawList.map((item, idx) =>
    validateRepertoire(item, `backup repertoires[${idx}]`),
  );

  const rawPersonalBooks =
    isRecord(parsed) && Array.isArray(parsed.personalBooks) ? parsed.personalBooks : [];
  const personalBooks = rawPersonalBooks.map((item, idx) =>
    validatePersonalBook(item, `backup personalBooks[${idx}]`),
  );

  const database = options.database ?? db;
  let restored = repertoires;
  await database.transaction(
    'rw',
    [database.repertoires, database.personalBooks, database.deletedRepertoires],
    async () => {
      if (options.replaceExisting) {
        await database.repertoires.clear();
        await database.personalBooks.clear();
      }
      // Restoring is deliberate: restored repertoires and moves count as re-created, so sync keeps them.
      restored = await saveRepertoires(repertoires, database);
      if (personalBooks.length > 0) {
        await database.personalBooks.bulkPut(personalBooks);
      }
    },
  );

  return restored;
}

function extractRepertoireList(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (isRecord(parsed) && Array.isArray(parsed.repertoires)) {
    return parsed.repertoires;
  }
  if (isRecord(parsed) && typeof parsed.id === 'string' && isRecord(parsed.nodes)) {
    return [parsed];
  }
  throw new Error('Invalid backup payload: expected { repertoires: [...] } or Repertoire[]');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isColor(value: unknown): value is Color {
  return value === 'w' || value === 'b';
}

function validateEdge(raw: unknown, ctx: string): RepertoireEdge {
  if (!isRecord(raw)) {
    throw new Error(`${ctx} must be an object`);
  }
  if (typeof raw.uci !== 'string' || raw.uci.length < 4) {
    throw new Error(`${ctx}.uci must be a valid UCI move string`);
  }
  if (typeof raw.san !== 'string' || raw.san.length === 0) {
    throw new Error(`${ctx}.san must be a non-empty string`);
  }
  if (typeof raw.nextFen !== 'string' || raw.nextFen.length === 0) {
    throw new Error(`${ctx}.nextFen must be a non-empty string`);
  }
  if (raw.nags !== undefined && (!Array.isArray(raw.nags) || raw.nags.some((n) => typeof n !== 'number'))) {
    throw new Error(`${ctx}.nags must be an array of numbers`);
  }
  const rawAnn = raw.annotations;
  const arrows =
    isRecord(rawAnn) && Array.isArray(rawAnn.arrows) ? rawAnn.arrows : [];
  const circles =
    isRecord(rawAnn) && Array.isArray(rawAnn.circles) ? rawAnn.circles : [];

  return {
    ...(raw as unknown as RepertoireEdge),
    nags: Array.isArray(raw.nags) ? [...raw.nags] : [],
    annotations: {
      arrows: [...arrows],
      circles: [...circles],
    },
  };
}

function validateNode(raw: unknown, key: string, ctx: string): RepertoireNode {
  if (!isRecord(raw)) {
    throw new Error(`${ctx} must be an object`);
  }
  if (typeof raw.fen !== 'string' || raw.fen.length === 0) {
    throw new Error(`${ctx}.fen must be a non-empty string`);
  }
  if (!isColor(raw.turn)) {
    throw new Error(`${ctx}.turn must be 'w' or 'b'`);
  }
  if (!Array.isArray(raw.edges)) {
    throw new Error(`${ctx}.edges must be an array`);
  }
  if (raw.card !== undefined && raw.card !== null && !isRecord(raw.card)) {
    throw new Error(`${ctx}.card must be an object`);
  }

  const edges = raw.edges.map((edge, idx) => validateEdge(edge, `${ctx}[${key}].edges[${idx}]`));
  const node: RepertoireNode = {
    ...(raw as unknown as RepertoireNode),
    edges,
  };
  if (raw.card === null) {
    delete node.card;
  }
  return node;
}

function validateRepertoire(raw: unknown, ctx: string): Repertoire {
  if (!isRecord(raw)) {
    throw new Error(`${ctx} must be an object`);
  }
  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    throw new Error(`${ctx}.id must be a non-empty string`);
  }
  if (typeof raw.name !== 'string') {
    throw new Error(`${ctx}.name must be a string`);
  }
  if (!isColor(raw.color)) {
    throw new Error(`${ctx}.color must be 'w' or 'b'`);
  }
  if (typeof raw.rootFen !== 'string' || raw.rootFen.length === 0) {
    throw new Error(`${ctx}.rootFen must be a non-empty string`);
  }
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) {
    throw new Error(`${ctx}.updatedAt must be a finite number`);
  }
  if (!isRecord(raw.nodes)) {
    throw new Error(`${ctx}.nodes must be a record object`);
  }

  const nodes: Record<string, RepertoireNode> = {};
  for (const [fenKey, nodeVal] of Object.entries(raw.nodes)) {
    nodes[fenKey] = validateNode(nodeVal, fenKey, `${ctx}.nodes`);
  }

  return {
    ...(raw as unknown as Repertoire),
    nodes: nodes as Repertoire['nodes'],
  };
}

function validatePersonalBook(raw: unknown, ctx: string): PersonalBook {
  if (!isRecord(raw)) {
    throw new Error(`${ctx} must be an object`);
  }
  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    throw new Error(`${ctx}.id must be a non-empty string`);
  }
  if (typeof raw.username !== 'string') {
    throw new Error(`${ctx}.username must be a string`);
  }
  if (raw.platform !== 'chesscom' && raw.platform !== 'lichess') {
    throw new Error(`${ctx}.platform must be 'chesscom' or 'lichess'`);
  }
  if (!isColor(raw.color)) {
    throw new Error(`${ctx}.color must be 'w' or 'b'`);
  }
  if (typeof raw.totalGamesIndexed !== 'number' || !Number.isFinite(raw.totalGamesIndexed)) {
    throw new Error(`${ctx}.totalGamesIndexed must be a finite number`);
  }
  const sealedArchiveMonths = Array.isArray(raw.sealedArchiveMonths)
    ? raw.sealedArchiveMonths.filter((m): m is string => typeof m === 'string')
    : [];
  const lastSyncedTimestampMs =
    typeof raw.lastSyncedTimestampMs === 'number' && Number.isFinite(raw.lastSyncedTimestampMs)
      ? raw.lastSyncedTimestampMs
      : 0;
  const nodes = isRecord(raw.nodes) ? (raw.nodes as PersonalBook['nodes']) : {};

  return {
    ...(raw as unknown as PersonalBook),
    sealedArchiveMonths,
    lastSyncedTimestampMs,
    nodes,
  };
}
