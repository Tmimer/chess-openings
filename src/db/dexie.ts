/**
 * Dexie IndexedDB persistence layer for VenomRep.
 *
 * Stores user repertoires (`repertoires`, keyed by `id`), Lichess Explorer
 * responses (`explorerCache`, keyed by normalized request cache key), and
 * indexed lifetime personal game books (`personalBooks`, keyed by `id`).
 */
import Dexie, { type EntityTable } from 'dexie';
import type { LichessExplorerResponse } from '../core/lichessAutoBuilder';
import type { Color, PersonalBook, Repertoire } from '../core/types';
import { createSeedRepertoires } from '../seeds';

export interface ExplorerCacheEntry {
  key: string;
  response: LichessExplorerResponse;
  cachedAt: number;
}

export class VenomRepDB extends Dexie {
  repertoires!: EntityTable<Repertoire, 'id'>;
  explorerCache!: EntityTable<ExplorerCacheEntry, 'key'>;
  personalBooks!: EntityTable<PersonalBook, 'id'>;

  constructor(name = 'VenomRepDB') {
    super(name);
    this.version(1).stores({
      repertoires: 'id, name, color, updatedAt',
      explorerCache: 'key, cachedAt',
    });
    this.version(2).stores({
      repertoires: 'id, name, color, updatedAt',
      explorerCache: 'key, cachedAt',
      personalBooks: 'id, username, platform, color, [platform+username+color]',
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

function hasEdgeSan(rep: Repertoire, san: string): boolean {
  for (const node of Object.values(rep.nodes)) {
    if (node.edges.some((e) => e.san === san)) return true;
  }
  return false;
}

/**
 * Populate the 4 starter seed repertoires on first boot when the `repertoires`
 * table is empty, and upgrade an outdated unmodified/legacy `seed-smith-morra-gambit`
 * to the corrected Esserman theory (preserving existing FSRS cards on shared FENs).
 * Runs inside a read-write transaction to prevent concurrent duplicate seeding.
 */
export async function ensureSeedRepertoiresLoaded(
  database: VenomRepDB = db,
): Promise<Repertoire[]> {
  return database.transaction('rw', database.repertoires, async () => {
    const existing = await database.repertoires.orderBy('id').toArray();
    if (existing.length === 0) {
      const seeds = createSeedRepertoires();
      await database.repertoires.bulkPut(seeds);
      return database.repertoires.orderBy('id').toArray();
    }

    const oldSmithMorra = existing.find((r) => r.id === 'seed-smith-morra-gambit');
    if (oldSmithMorra && !hasEdgeSan(oldSmithMorra, 'Qh2#')) {
      const freshSm = createSeedRepertoires().find((r) => r.id === 'seed-smith-morra-gambit');
      if (freshSm) {
        const mergedNodes = { ...freshSm.nodes };
        for (const [fen, newNode] of Object.entries(mergedNodes)) {
          const prevNode = oldSmithMorra.nodes[fen as keyof typeof oldSmithMorra.nodes];
          if (prevNode?.card) {
            mergedNodes[fen as keyof typeof mergedNodes] = {
              ...newNode,
              card: prevNode.card,
            };
          }
        }
        await database.repertoires.put({ ...freshSm, nodes: mergedNodes });
        return database.repertoires.orderBy('id').toArray();
      }
    }

    return existing;
  });
}

/**
 * Force-replace all 4 starter seed repertoires in IndexedDB with fresh compilations
 * from `createSeedRepertoires()`, preserving any user-created non-seed repertoires.
 */
export async function resetSeedRepertoires(
  database: VenomRepDB = db,
): Promise<Repertoire[]> {
  return database.transaction('rw', database.repertoires, async () => {
    const freshSeeds = createSeedRepertoires();
    await database.repertoires.bulkPut(freshSeeds);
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

export interface PersonalBookQuery {
  id?: string;
  username?: string;
  platform?: PersonalBook['platform'];
  color?: Color;
}

/**
 * Retrieve a persisted PersonalBook by `id`, `{ id | platform, username, color }`,
 * or `(platform, username, color)`. Username lookups match case-insensitively.
 */
export async function getPersonalBook(
  id: string,
  database?: VenomRepDB,
): Promise<PersonalBook | undefined>;
export async function getPersonalBook(
  query: PersonalBookQuery,
  database?: VenomRepDB,
): Promise<PersonalBook | undefined>;
export async function getPersonalBook(
  platform: PersonalBook['platform'],
  username: string,
  color: Color,
  database?: VenomRepDB,
): Promise<PersonalBook | undefined>;
export async function getPersonalBook(
  idOrQueryOrPlatform: string | PersonalBookQuery,
  usernameOrDb?: string | VenomRepDB,
  color?: Color,
  database: VenomRepDB = db,
): Promise<PersonalBook | undefined> {
  if (
    typeof idOrQueryOrPlatform === 'string' &&
    typeof usernameOrDb === 'string' &&
    color !== undefined
  ) {
    return lookupPersonalBookByTuple(idOrQueryOrPlatform as PersonalBook['platform'], usernameOrDb, color, database);
  }

  if (typeof idOrQueryOrPlatform === 'string') {
    const targetDb = typeof usernameOrDb === 'object' ? usernameOrDb : db;
    return targetDb.personalBooks.get(idOrQueryOrPlatform);
  }

  const targetDb = typeof usernameOrDb === 'object' ? usernameOrDb : db;
  if (idOrQueryOrPlatform.id) {
    const byId = await targetDb.personalBooks.get(idOrQueryOrPlatform.id);
    if (byId) return byId;
  }
  if (idOrQueryOrPlatform.platform && idOrQueryOrPlatform.username && idOrQueryOrPlatform.color) {
    return lookupPersonalBookByTuple(
      idOrQueryOrPlatform.platform,
      idOrQueryOrPlatform.username,
      idOrQueryOrPlatform.color,
      targetDb,
    );
  }
  return undefined;
}

async function lookupPersonalBookByTuple(
  platform: PersonalBook['platform'],
  username: string,
  color: Color,
  database: VenomRepDB,
): Promise<PersonalBook | undefined> {
  const trimmed = username.trim();
  if (!trimmed) return undefined;

  const exact = await database.personalBooks
    .where('[platform+username+color]')
    .equals([platform, trimmed, color])
    .first();
  if (exact) return exact;

  const lowered = trimmed.toLowerCase();
  if (lowered !== trimmed) {
    const lowerExact = await database.personalBooks
      .where('[platform+username+color]')
      .equals([platform, lowered, color])
      .first();
    if (lowerExact) return lowerExact;
  }

  const candidates = await database.personalBooks
    .where('platform')
    .equals(platform)
    .filter((entry) => entry.color === color && entry.username.trim().toLowerCase() === lowered)
    .toArray();
  return candidates[0];
}

/** Insert or update a PersonalBook (preserving `sealedArchiveMonths` and indexed nodes). */
export async function savePersonalBook(
  book: PersonalBook,
  database: VenomRepDB = db,
): Promise<void> {
  await database.personalBooks.put(book);
}

/** Fetch all persisted PersonalBooks. */
export async function getAllPersonalBooks(
  database: VenomRepDB = db,
): Promise<PersonalBook[]> {
  return database.personalBooks.toArray();
}

/** Delete a persisted PersonalBook by `id`. */
export async function deletePersonalBook(
  id: string,
  database: VenomRepDB = db,
): Promise<void> {
  await database.personalBooks.delete(id);
}
