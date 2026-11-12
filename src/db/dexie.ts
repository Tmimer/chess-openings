/**
 * Dexie IndexedDB persistence layer for VenomRep.
 *
 * Stores user repertoires (`repertoires`, keyed by `id`) and Lichess Explorer
 * responses (`explorerCache`, keyed by normalized request cache key).
 */
import Dexie, { type EntityTable } from 'dexie';
import type { LichessExplorerResponse } from '../core/lichessAutoBuilder';
import type { Repertoire } from '../core/types';
import { createSeedRepertoires } from '../seeds';

export interface ExplorerCacheEntry {
  key: string;
  response: LichessExplorerResponse;
  cachedAt: number;
}

export class VenomRepDB extends Dexie {
  repertoires!: EntityTable<Repertoire, 'id'>;
  explorerCache!: EntityTable<ExplorerCacheEntry, 'key'>;

  constructor(name = 'VenomRepDB') {
    super(name);
    this.version(1).stores({
      repertoires: 'id, name, color, updatedAt',
      explorerCache: 'key, cachedAt',
    });
  }
}

export const db = new VenomRepDB();

/** Return all stored repertoires ordered deterministically by id. */
export async function getAllRepertoires(database: VenomRepDB = db): Promise<Repertoire[]> {
  return database.repertoires.orderBy('id').toArray();
}

/** Return a single repertoire by its id, or `undefined` if not found. */
export async function getRepertoireById(
  id: string,
  database: VenomRepDB = db,
): Promise<Repertoire | undefined> {
  return database.repertoires.get(id);
}

/** Create or update a repertoire in IndexedDB, preserving caller timestamps. */
export async function saveRepertoire(
  repertoire: Repertoire,
  database: VenomRepDB = db,
): Promise<Repertoire> {
  await database.repertoires.put(repertoire);
  return repertoire;
}

/** Delete a repertoire by id (no-op if it does not exist). */
export async function deleteRepertoire(id: string, database: VenomRepDB = db): Promise<void> {
  await database.repertoires.delete(id);
}

/**
 * Populate the 4 starter seed repertoires on first boot when the `repertoires`
 * table is empty. Runs inside a read-write transaction to prevent concurrent
 * duplicate seeding (e.g. under React StrictMode double-effects).
 */
export async function ensureSeedRepertoiresLoaded(
  database: VenomRepDB = db,
): Promise<Repertoire[]> {
  return database.transaction('rw', database.repertoires, async () => {
    const existing = await database.repertoires.orderBy('id').toArray();
    if (existing.length > 0) {
      return existing;
    }
    const seeds = createSeedRepertoires();
    await database.repertoires.bulkPut(seeds);
    return database.repertoires.orderBy('id').toArray();
  });
}

/** Retrieve a cached Lichess Explorer entry by cache key. */
export async function getCachedExplorerEntry(
  key: string,
  database: VenomRepDB = db,
): Promise<ExplorerCacheEntry | undefined> {
  return database.explorerCache.get(key);
}

/** Store a Lichess Explorer response in IndexedDB cache. */
export async function putCachedExplorerEntry(
  key: string,
  response: LichessExplorerResponse,
  database: VenomRepDB = db,
): Promise<ExplorerCacheEntry> {
  const entry: ExplorerCacheEntry = { key, response, cachedAt: Date.now() };
  await database.explorerCache.put(entry);
  return entry;
}

/** Clear all cached Lichess Explorer entries. */
export async function clearExplorerCache(database: VenomRepDB = db): Promise<void> {
  await database.explorerCache.clear();
}
