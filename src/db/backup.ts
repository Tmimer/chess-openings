/**
 * Backups as files. A harvested game history easily makes a backup of 100 MB: turning that into text, or
 * reading it back, would freeze the page for seconds. Both run in a worker, and the text never passes through
 * the page (least of all through a text box).
 */
import type { PersonalBook, Repertoire } from '../core/types';
import { db, getAllPersonalBooks, getAllRepertoires } from './dexie';
import type { VenomRepDB } from './dexie';
import { BACKUP_FORMAT_VERSION, importBackupJson } from './syncClient';

/** Book positions per piece of text. Pieces keep any single string far below the engine's length limit. */
const NODES_PER_PART = 2_000;

function* bookParts(book: PersonalBook): Generator<string> {
  const { nodes, ...meta } = book;
  yield `${JSON.stringify(meta).slice(0, -1)},"nodes":{`;
  let part: string[] = [];
  let separator = '';
  for (const [fen, node] of Object.entries(nodes)) {
    part.push(`${JSON.stringify(fen)}:${JSON.stringify(node)}`);
    if (part.length < NODES_PER_PART) continue;
    yield separator + part.join(',');
    separator = ',';
    part = [];
  }
  yield `${part.length > 0 ? separator + part.join(',') : ''}}}`;
}

/** The backup in pieces; joined they are what `importBackupJson` reads. */
export function* backupParts(repertoires: Repertoire[], personalBooks: PersonalBook[], now: Date): Generator<string> {
  const head = { version: BACKUP_FORMAT_VERSION, exportedAt: now.toISOString(), syncedAt: now.getTime() };
  yield `${JSON.stringify(head).slice(0, -1)},"repertoires":[`;
  for (const [i, rep] of repertoires.entries()) yield `${i > 0 ? ',' : ''}${JSON.stringify(rep)}`;
  yield ']';
  if (personalBooks.length > 0) {
    yield ',"personalBooks":[';
    for (const [i, book] of personalBooks.entries()) {
      if (i > 0) yield ',';
      yield* bookParts(book);
    }
    yield ']';
  }
  yield '}';
}

export async function buildBackupBlob(database: VenomRepDB = db): Promise<Blob> {
  const [repertoires, books] = await Promise.all([getAllRepertoires(database), getAllPersonalBooks(database)]);
  return new Blob([...backupParts(repertoires, books, new Date())], { type: 'application/json' });
}

/** Restore a backup; returns the ids of the restored repertoires. */
export async function restoreBackupBlob(backup: Blob, database: VenomRepDB = db): Promise<string[]> {
  const restored = await importBackupJson(await backup.text(), { database });
  return restored.map((r) => r.id);
}

/* -------------------------------------------------------------------------- */
/* In the worker                                                              */
/* -------------------------------------------------------------------------- */

export type BackupRequest = { type: 'export' } | { type: 'restore'; backup: Blob };
export type BackupResponse =
  | { type: 'exported'; backup: Blob }
  | { type: 'restored'; ids: string[] }
  | { type: 'failed'; message: string };

export async function handleBackupRequest(request: BackupRequest): Promise<BackupResponse> {
  try {
    return request.type === 'export'
      ? { type: 'exported', backup: await buildBackupBlob() }
      : { type: 'restored', ids: await restoreBackupBlob(request.backup) };
  } catch (err) {
    return { type: 'failed', message: err instanceof Error ? err.message : String(err) };
  }
}

async function run(request: BackupRequest): Promise<BackupResponse> {
  const canUseWorker = typeof Worker !== 'undefined' && import.meta.env?.MODE !== 'test';
  if (!canUseWorker) return handleBackupRequest(request);
  const worker = new Worker(new URL('../workers/backup.worker.ts', import.meta.url), { type: 'module' });
  try {
    return await new Promise<BackupResponse>((resolve, reject) => {
      worker.addEventListener('message', (e: MessageEvent<BackupResponse>) => resolve(e.data));
      worker.addEventListener('error', (e) => reject(new Error(e.message || 'The backup worker could not be loaded')));
      worker.postMessage(request);
    });
  } finally {
    worker.terminate();
  }
}

/** All repertoires and game histories as a JSON file. */
export async function createBackup(): Promise<Blob> {
  const response = await run({ type: 'export' });
  if (response.type === 'exported') return response.backup;
  throw new Error(response.type === 'failed' ? response.message : 'Unexpected answer from the backup worker');
}

/** Restore a backup file (or pasted text) into the database; returns the ids of the restored repertoires. */
export async function restoreBackup(backup: Blob): Promise<string[]> {
  const response = await run({ type: 'restore', backup });
  if (response.type === 'restored') return response.ids;
  throw new Error(response.type === 'failed' ? response.message : 'Unexpected answer from the backup worker');
}
