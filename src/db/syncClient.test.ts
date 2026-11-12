import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Rating, fsrs } from 'ts-fsrs';
import { gradeAttempt } from '../core/drillEngine';
import { compilePgnToRepertoire } from '../core/pgnCompiler';
import type { Repertoire, SyncPayload } from '../core/types';
import {
  LAST_SYNCED_AT_KEY,
  clearExplorerCache,
  db,
  deleteRepertoire,
  ensureSeedRepertoiresLoaded,
  exportBackupJson,
  getAllRepertoires,
  getCachedExplorerEntry,
  getLastSyncedAt,
  getRepertoireById,
  importBackupJson,
  putCachedExplorerEntry,
  saveRepertoire,
  syncWithServer,
} from './index';

describe('Dexie persistence, seed loading, backup, and syncClient', () => {
  beforeEach(async () => {
    await db.repertoires.clear();
    await db.explorerCache.clear();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('performs CRUD operations on repertoires and explorerCache', async () => {
    const custom = compilePgnToRepertoire('1. e4 c5 2. Nf3 d6 *', 'Custom Sicilian', 'b', {
      id: 'custom-1',
      now: new Date('2026-04-01T00:00:00.000Z'),
    });

    await saveRepertoire(custom);
    expect(await getRepertoireById('custom-1')).toEqual(custom);
    expect(await getAllRepertoires()).toEqual([custom]);

    const updated: Repertoire = {
      ...custom,
      name: 'Custom Sicilian v2',
      updatedAt: custom.updatedAt + 1000,
    };
    await saveRepertoire(updated);
    expect((await getRepertoireById('custom-1'))?.name).toBe('Custom Sicilian v2');

    await deleteRepertoire('custom-1');
    expect(await getRepertoireById('custom-1')).toBeUndefined();
    expect(await getAllRepertoires()).toEqual([]);

    // explorerCache CRUD
    await putCachedExplorerEntry('lichess|start|r:1800|s:blitz', {
      white: 10,
      draws: 5,
      black: 8,
      moves: [{ uci: 'e2e4', san: 'e4', white: 10, draws: 5, black: 8 }],
    });
    const cached = await getCachedExplorerEntry('lichess|start|r:1800|s:blitz');
    expect(cached?.response.moves[0]?.san).toBe('e4');
    await clearExplorerCache();
    expect(await getCachedExplorerEntry('lichess|start|r:1800|s:blitz')).toBeUndefined();
  });

  it('seeds all 4 starter repertoires on first boot and is idempotent on subsequent or concurrent calls', async () => {
    const [firstCall, secondCall] = await Promise.all([
      ensureSeedRepertoiresLoaded(),
      ensureSeedRepertoiresLoaded(),
    ]);

    expect(firstCall).toHaveLength(4);
    expect(secondCall).toHaveLength(4);

    const stored = await getAllRepertoires();
    expect(stored.map((r) => r.name).sort()).toEqual([
      "King's Indian Defense",
      'Scotch Gambit',
      'Sicilian Najdorf & Dragon',
      'Smith-Morra Gambit',
    ]);

    // Modifying or deleting one seed must NOT trigger re-seeding while DB is non-empty
    await deleteRepertoire(stored[0]!.id);
    const afterDelete = await ensureSeedRepertoiresLoaded();
    expect(afterDelete).toHaveLength(3);
  });

  it('does not overwrite existing custom repertoires during ensureSeedRepertoiresLoaded', async () => {
    const custom = compilePgnToRepertoire('1. d4 d5 *', 'Queen Gambit Only', 'w', {
      id: 'existing-custom',
    });
    await saveRepertoire(custom);

    const result = await ensureSeedRepertoiresLoaded();
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe('existing-custom');
  });

  it('round-trips repertoires through exportBackupJson and importBackupJson', async () => {
    const seeded = await ensureSeedRepertoiresLoaded();
    const firstRep = seeded[0]!;
    const trainableNode = Object.values(firstRep.nodes).find((n) => n.card)!;
    const graded = gradeAttempt({
      node: trainableNode,
      attemptNumber: 1,
      playedUci: trainableNode.edges[0]!.uci,
      elapsedMs: 1200,
      sessionWeakQueue: [],
      now: new Date('2026-05-01T12:00:00.000Z'),
      scheduler: fsrs(),
    });
    expect(graded.fsrsRatingApplied).toBe(Rating.Good);
    const modified: Repertoire = {
      ...firstRep,
      nodes: {
        ...firstRep.nodes,
        [trainableNode.fen]: { ...trainableNode, card: graded.card },
      },
      updatedAt: Date.parse('2026-05-01T12:00:00.000Z'),
    };
    await saveRepertoire(modified);

    const beforeExport = await getAllRepertoires();
    const json = await exportBackupJson();

    // Wipe DB and restore from JSON backup
    await db.repertoires.clear();
    expect(await getAllRepertoires()).toEqual([]);

    const restored = await importBackupJson(json);
    expect(restored).toHaveLength(4);

    const afterRestore = await getAllRepertoires();
    expect(afterRestore).toEqual(beforeExport);
    const restoredFirst = afterRestore.find((r) => r.id === firstRep.id)!;
    expect(restoredFirst.nodes[trainableNode.fen]?.card?.lastReviewMs).toBe(
      Date.parse('2026-05-01T12:00:00.000Z'),
    );
  });

  it('rejects invalid backup JSON cleanly without corrupting Dexie', async () => {
    const custom = compilePgnToRepertoire('1. e4 e5 *', 'Keep Safe', 'w', { id: 'keep-1' });
    await saveRepertoire(custom);

    await expect(importBackupJson('{not valid json')).rejects.toThrow(/Invalid backup JSON/i);
    await expect(importBackupJson(JSON.stringify({ repertoires: [{ id: 'bad' }] }))).rejects.toThrow();

    expect(await getAllRepertoires()).toEqual([custom]);
  });

  it('syncWithServer posts local repertoires, merges server response into Dexie, and persists lastSyncedAt', async () => {
    const localRep = compilePgnToRepertoire('1. e4 e5 2. Nf3 *', 'Local Rep', 'w', {
      id: 'rep-local',
      now: new Date('2026-05-01T00:00:00.000Z'),
    });
    const remoteRep = compilePgnToRepertoire('1. d4 Nf6 2. c4 *', 'Remote Rep', 'b', {
      id: 'rep-remote',
      now: new Date('2026-05-02T00:00:00.000Z'),
    });
    await saveRepertoire(localRep);

    const serverMergedPayload: SyncPayload = {
      repertoires: [
        { ...localRep, updatedAt: localRep.updatedAt + 500 },
        remoteRep,
      ],
      syncedAt: 1_780_000_123_456,
    };

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(JSON.stringify(serverMergedPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await syncWithServer('http://192.168.1.50:8000/');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe('http://192.168.1.50:8000/api/sync');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      'Content-Type': 'application/json',
      Accept: 'application/json',
    });

    const sentBody = JSON.parse(String(init?.body)) as SyncPayload;
    expect(sentBody).toEqual({
      repertoires: [localRep],
      syncedAt: 0,
    });

    expect(result).toEqual(serverMergedPayload);
    expect(localStorage.getItem(LAST_SYNCED_AT_KEY)).toBe('1780000123456');
    expect(getLastSyncedAt()).toBe(1_780_000_123_456);

    const stored = await getAllRepertoires();
    expect(stored.map((r) => r.id)).toEqual(['rep-local', 'rep-remote']);
    expect(stored[0]!.updatedAt).toBe(localRep.updatedAt + 500);

    // Second sync should forward the persisted syncedAt timestamp
    const secondPayload: SyncPayload = {
      repertoires: stored,
      syncedAt: 1_780_000_999_000,
    };
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(secondPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await syncWithServer();
    expect(fetchMock.mock.calls[1]![0]).toBe('/api/sync');
    const secondSent = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)) as SyncPayload;
    expect(secondSent.syncedAt).toBe(1_780_000_123_456);
    expect(getLastSyncedAt()).toBe(1_780_000_999_000);
  });

  it('throws on HTTP error in syncWithServer without modifying Dexie or localStorage', async () => {
    const localRep = compilePgnToRepertoire('1. e4 c5 *', 'Keep Local', 'w', { id: 'r1' });
    await saveRepertoire(localRep);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Server error', { status: 500, statusText: 'Internal Error' })),
    );

    await expect(syncWithServer('http://localhost:8000')).rejects.toThrow(/Sync failed with HTTP 500/);
    expect(await getAllRepertoires()).toEqual([localRep]);
    expect(getLastSyncedAt()).toBeNull();
  });
});
