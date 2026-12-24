/**
 * Dexie IndexedDB persistence layer for VenomRep.
 *
 * Stores user repertoires (`repertoires`, keyed by `id`), Lichess Explorer
 * responses (`explorerCache`, keyed by normalized request cache key), and
 * indexed lifetime personal game books (`personalBooks`, keyed by `id`).
 */
import Dexie, { type EntityTable } from 'dexie';
import type { LichessExplorerResponse } from '../core/lichessAutoBuilder';
import { deletedEdgeKey } from '../core/types';
import type { Color, PersonalBook, Repertoire, RepertoireNode } from '../core/types';
import { createSeedRepertoires } from '../seeds';

export interface ExplorerCacheEntry {
  key: string;
  response: LichessExplorerResponse;
  cachedAt: number;
}

/** A deleted repertoire, kept so sync can delete it on the other devices too. */
export interface DeletedRepertoire {
  id: string;
  deletedAt: number;
}

/** `updatedAt` of untouched starter repertoires: older than any deletion, so deleting a starter sticks. */
export const SEED_UPDATED_AT = 1;

export class VenomRepDB extends Dexie {
  repertoires!: EntityTable<Repertoire, 'id'>;
  explorerCache!: EntityTable<ExplorerCacheEntry, 'key'>;
  personalBooks!: EntityTable<PersonalBook, 'id'>;
  deletedRepertoires!: EntityTable<DeletedRepertoire, 'id'>;
  opponentBooks!: EntityTable<PersonalBook, 'id'>;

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
    this.version(3).stores({
      repertoires: 'id, name, color, updatedAt',
      explorerCache: 'key, cachedAt',
      personalBooks: 'id, username, platform, color, [platform+username+color]',
      deletedRepertoires: 'id',
    });
    // Other players' games, for preparing against them. Kept apart from `personalBooks`, which are the
    // user's own games and are synced and used for their statistics.
    this.version(4).stores({
      repertoires: 'id, name, color, updatedAt',
      explorerCache: 'key, cachedAt',
      personalBooks: 'id, username, platform, color, [platform+username+color]',
      deletedRepertoires: 'id',
      opponentBooks: 'id',
    });
  }
}

/**
 * Carry the deletion history of the stored copy (`prev`) into `next`, so sync can tell deleted moves from
 * new ones:
 * - `deletedEdges` from both copies are kept (latest deletion time per move);
 * - a move that `prev` didn't have gets `addedAt = now`, so a move re-added after a deletion survives sync;
 * - a move both copies have keeps its `addedAt`;
 * - a comment that changed gets `commentAt = now`, so the edit wins over older copies.
 *
 * With `keepNewerCards`, a stored FSRS card that was reviewed later than the one in `next` stays: `next` was
 * then made from a copy that is behind (a review or a sync was saved in between).
 */
export function withEditHistory(
  prev: Repertoire | undefined,
  next: Repertoire,
  now: number,
  keepNewerCards = false,
): Repertoire {
  if (!prev) return next;
  const deletedEdges: Record<string, number> = { ...prev.deletedEdges };
  for (const [key, at] of Object.entries(next.deletedEdges ?? {})) {
    deletedEdges[key] = Math.max(deletedEdges[key] ?? 0, at);
  }
  const nodes = { ...next.nodes };
  for (const [fen, node] of Object.entries(next.nodes) as Array<[keyof typeof nodes, RepertoireNode]>) {
    const prevEdges = prev.nodes[fen]?.edges ?? [];
    let changed = false;
    const edges = node.edges.map((edge) => {
      const before = prevEdges.find((e) => e.uci === edge.uci);
      const deletedAt = deletedEdges[deletedEdgeKey(fen, edge.uci)];
      let addedAt = before
        ? before.addedAt === undefined || edge.addedAt === undefined
          ? (edge.addedAt ?? before.addedAt)
          : Math.max(edge.addedAt, before.addedAt)
        : (edge.addedAt ?? now);
      // A move re-added or restored from backup after a deletion must move strictly past the tombstone
      // (`addedAt > deletedAt`) so the next sync keeps it instead of re-deleting it.
      if (!before && deletedAt !== undefined && (addedAt ?? 0) <= deletedAt) {
        addedAt = Math.max(addedAt ?? now, now, deletedAt + 1);
      }
      const commentEdited =
        before !== undefined &&
        (before.comment ?? '') !== (edge.comment ?? '') &&
        (edge.commentAt ?? 0) <= (before.commentAt ?? 0);
      if (addedAt === edge.addedAt && !commentEdited) return edge;
      changed = true;
      return {
        ...edge,
        ...(addedAt === undefined ? {} : { addedAt }),
        ...(commentEdited ? { commentAt: now } : {}),
      };
    });
    if (changed) nodes[fen] = { ...node, edges };
    const storedCard = prev.nodes[fen]?.card;
    const isBehind = storedCard && storedCard.lastReviewMs > (node.card?.lastReviewMs ?? 0);
    if (keepNewerCards && isBehind && node.edges.length > 0) {
      nodes[fen] = { ...nodes[fen]!, card: storedCard };
    }
  }
  const result: Repertoire = { ...next, nodes };
  if (Object.keys(deletedEdges).length > 0) result.deletedEdges = deletedEdges;
  return result;
}

/**
 * Write repertoires, keeping their deletion history (see {@link withEditHistory}). A repertoire saved again
 * after it was deleted is treated as re-created: its `updatedAt` moves past the deletion so sync keeps it.
 * Call inside a transaction covering `repertoires` and `deletedRepertoires`.
 */
async function putWithHistory(
  reps: Repertoire[],
  database: VenomRepDB,
  keepNewerCards = false,
): Promise<Repertoire[]> {
  const now = Date.now();
  const ids = reps.map((r) => r.id);
  const [prevs, tombs] = await Promise.all([
    database.repertoires.bulkGet(ids),
    database.deletedRepertoires.bulkGet(ids),
  ]);
  const out = reps.map((rep, i) => {
    let next = withEditHistory(prevs[i], rep, now, keepNewerCards);
    const tomb = tombs[i];
    if (tomb && next.updatedAt <= tomb.deletedAt) {
      next = { ...next, updatedAt: Math.max(now, tomb.deletedAt + 1) };
    }
    return next;
  });
  if (out.length > 0) await database.repertoires.bulkPut(out);
  return out;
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

/**
 * Create or update a repertoire in IndexedDB, keeping its deletion history for sync and any review that is
 * newer than the one in `repertoire` (see {@link withEditHistory}). Returns the stored copy.
 */
export async function saveRepertoire(
  repertoire: Repertoire,
  database: VenomRepDB = db,
): Promise<Repertoire> {
  return database.transaction('rw', database.repertoires, database.deletedRepertoires, async () => {
    const [saved] = await putWithHistory([repertoire], database, true);
    return saved!;
  });
}

/** Restore several repertoires at once, cards included, keeping their deletion history. */
export async function saveRepertoires(
  repertoires: Repertoire[],
  database: VenomRepDB = db,
): Promise<Repertoire[]> {
  return database.transaction('rw', database.repertoires, database.deletedRepertoires, () =>
    putWithHistory(repertoires, database),
  );
}

/** Delete a repertoire by id and remember the deletion so sync removes it on other devices too. */
export async function deleteRepertoire(id: string, database: VenomRepDB = db): Promise<void> {
  await database.transaction('rw', database.repertoires, database.deletedRepertoires, async () => {
    await database.repertoires.delete(id);
    await database.deletedRepertoires.put({ id, deletedAt: Date.now() });
  });
}

/** All remembered repertoire deletions as `id → deletedAt`. */
export async function getDeletedRepertoires(database: VenomRepDB = db): Promise<Record<string, number>> {
  const rows = await database.deletedRepertoires.toArray();
  return Object.fromEntries(rows.map((r) => [r.id, r.deletedAt]));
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
 * to the corrected Esserman theory (preserving existing FSRS cards on shared FENs). A copy with deleted moves
 * isn't outdated, just edited: the user may have removed the very line the check looks for.
 * Runs inside a read-write transaction to prevent concurrent duplicate seeding.
 */
export async function ensureSeedRepertoiresLoaded(
  database: VenomRepDB = db,
): Promise<Repertoire[]> {
  return database.transaction('rw', database.repertoires, async () => {
    const existing = await database.repertoires.orderBy('id').toArray();
    if (existing.length === 0) {
      // Untouched starters are older than any deletion, so a starter deleted on another device stays deleted.
      const seeds = createSeedRepertoires().map((s) => ({ ...s, updatedAt: SEED_UPDATED_AT }));
      await database.repertoires.bulkPut(seeds);
      return database.repertoires.orderBy('id').toArray();
    }

    const oldSmithMorra = existing.find((r) => r.id === 'seed-smith-morra-gambit');
    if (oldSmithMorra && !oldSmithMorra.deletedEdges && !hasEdgeSan(oldSmithMorra, 'Qh2#')) {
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
  return database.transaction('rw', database.repertoires, database.deletedRepertoires, async () => {
    // A reset is deliberate: it brings back deleted starters (putWithHistory moves them past the deletion).
    await putWithHistory(createSeedRepertoires(), database);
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
