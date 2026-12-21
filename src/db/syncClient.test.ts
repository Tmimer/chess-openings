import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Rating, fsrs } from 'ts-fsrs';
import { gradeAttempt } from '../core/drillEngine';
import { compilePgnToRepertoire } from '../core/pgnCompiler';
import { LICHESS_TOKEN_STORAGE_KEY, setLichessToken } from '../core/lichessToken';
import type { PersonalBook, Repertoire, SyncPayload } from '../core/types';
import { STANDARD_START_FEN, normalizeFen } from '../core/pgnCompiler';
import {
  LAST_SYNCED_AT_KEY,
  clearExplorerCache,
  db,
  deletePersonalBook,
  deleteRepertoire,
  ensureSeedRepertoiresLoaded,
  exportBackupJson,
  getAllPersonalBooks,
  getAllRepertoires,
  getCachedExplorerEntry,
  getDeletedRepertoires,
  getLastSyncedAt,
  getPersonalBook,
  getRepertoireById,
  importBackupJson,
  putCachedExplorerEntry,
  resetSeedRepertoires,
  SEED_UPDATED_AT,
  savePersonalBook,
  saveRepertoire,
  syncWithServer,
} from './index';

describe('Dexie persistence, seed loading, backup, and syncClient', () => {
  beforeEach(async () => {
    await db.repertoires.clear();
    await db.explorerCache.clear();
    await db.personalBooks.clear();
    await db.deletedRepertoires.clear();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('persists and queries PersonalBooks (including sealedArchiveMonths and nodes)', async () => {
    const rootFen = normalizeFen(STANDARD_START_FEN);
    const e4Fen = normalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1');
    const book: PersonalBook = {
      id: 'chesscom:hikaru:w',
      username: 'Hikaru',
      platform: 'chesscom',
      color: 'w',
      totalGamesIndexed: 142,
      sealedArchiveMonths: ['2026/08', '2026/09'],
      lastSyncedTimestampMs: 1790000000000,
      nodes: {
        [rootFen]: {
          fen: rootFen,
          turn: 'w',
          totalGames: 142,
          wins: 90,
          draws: 22,
          losses: 30,
          playerMoves: {
            e2e4: {
              uci: 'e2e4',
              san: 'e4',
              nextFen: e4Fen,
              games: 100,
              wins: 66,
              draws: 14,
              losses: 20,
              lastPlayedMs: 1790000000000,
              avgOpponentRating: 2150,
            },
          },
          opponentMoves: {},
        },
      },
    };

    await savePersonalBook(book);

    const byId = await getPersonalBook('chesscom:hikaru:w');
    expect(byId?.totalGamesIndexed).toBe(142);
    expect(byId?.sealedArchiveMonths).toEqual(['2026/08', '2026/09']);
    expect(byId?.nodes[rootFen]?.playerMoves.e2e4?.san).toBe('e4');

    const byTupleCaseInsensitive = await getPersonalBook('chesscom', 'hikaru', 'w');
    expect(byTupleCaseInsensitive?.id).toBe('chesscom:hikaru:w');

    const byQuery = await getPersonalBook({
      platform: 'chesscom',
      username: 'HIKARU',
      color: 'w',
    });
    expect(byQuery?.id).toBe('chesscom:hikaru:w');

    expect(await getAllPersonalBooks()).toHaveLength(1);
    await deletePersonalBook('chesscom:hikaru:w');
    expect(await getPersonalBook('chesscom:hikaru:w')).toBeUndefined();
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

  it('upgrades outdated Smith-Morra seed automatically and resets all 4 seeds via resetSeedRepertoires', async () => {
    const outdatedSm = compilePgnToRepertoire('1. e4 c5 2. d4 *', 'Smith-Morra Gambit', 'w', {
      id: 'seed-smith-morra-gambit',
    });
    await saveRepertoire(outdatedSm);
    const custom = compilePgnToRepertoire('1. d4 d5 *', 'Custom Queen', 'w', { id: 'custom-rep' });
    await saveRepertoire(custom);

    const upgraded = await ensureSeedRepertoiresLoaded();
    const smAfterUpgrade = upgraded.find((r) => r.id === 'seed-smith-morra-gambit')!;
    expect(
      Object.values(smAfterUpgrade.nodes).some((n) => n.edges.some((e) => e.san === 'Qh2#')),
    ).toBe(true);

    const afterReset = await resetSeedRepertoires();
    expect(afterReset.some((r) => r.id === 'custom-rep')).toBe(true);
    expect(afterReset.filter((r) => r.id.startsWith('seed-'))).toHaveLength(4);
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

  it('syncWithServer keeps the personalBook with more games, with only the months that copy has sealed', async () => {
    const rootFen = normalizeFen(STANDARD_START_FEN);
    const localBook: PersonalBook = {
      id: 'chesscom:hikaru:w',
      username: 'Hikaru',
      platform: 'chesscom',
      color: 'w',
      totalGamesIndexed: 180,
      sealedArchiveMonths: ['2025/01', '2025/02'],
      lastSyncedTimestampMs: 1_700_000_000_000,
      nodes: {},
    };
    const remoteBook: PersonalBook = {
      id: 'chesscom:hikaru:w',
      username: 'Hikaru',
      platform: 'chesscom',
      color: 'w',
      totalGamesIndexed: 410,
      sealedArchiveMonths: ['2025/02', '2025/03'],
      lastSyncedTimestampMs: 1_750_000_000_000,
      nodes: {
        [rootFen]: {
          fen: rootFen,
          turn: 'w',
          totalGames: 410,
          wins: 250,
          draws: 60,
          losses: 100,
          playerMoves: {},
          opponentMoves: {},
        },
      },
    };

    await savePersonalBook(localBook);

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as SyncPayload;
      expect(sent.personalBooks).toHaveLength(1);
      expect(sent.personalBooks?.[0]?.totalGamesIndexed).toBe(180);

      const responsePayload: SyncPayload = {
        repertoires: [],
        personalBooks: [remoteBook],
        syncedAt: 1_800_000_000_000,
      };
      return new Response(JSON.stringify(responsePayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const result = await syncWithServer('http://localhost:8000', { fetchFn: fetchMock });
    expect(result.personalBooks).toHaveLength(1);
    expect(result.personalBooks?.[0]?.totalGamesIndexed).toBe(410);
    // 2025/01 was only counted on this device: it has to be fetched again for the winning copy.
    expect(result.personalBooks?.[0]?.sealedArchiveMonths).toEqual(['2025/02', '2025/03']);

    const persisted = await getPersonalBook('chesscom:hikaru:w');
    expect(persisted?.totalGamesIndexed).toBe(410);
    expect(persisted?.sealedArchiveMonths).toEqual(['2025/02', '2025/03']);
  });

  describe('changes made while a sync is running', () => {
    /** Server that echoes what it got, after running `meanwhile` on this device. */
    const echoServer = (meanwhile: () => Promise<unknown>) =>
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const sent = JSON.parse(String(init?.body)) as SyncPayload;
        await meanwhile();
        return new Response(JSON.stringify({ ...sent, syncedAt: 1 }), { headers: { 'Content-Type': 'application/json' } });
      });
    const make = (id: string) => compilePgnToRepertoire('1. e4 e5 2. Nf3 *', id, 'w', { id });

    it('keeps a card graded meanwhile', async () => {
      const rep = await saveRepertoire(make('a'));
      await saveRepertoire(make('b'));
      const root = rep.nodes[rep.rootFen]!;
      const out = gradeAttempt({ node: root, attemptNumber: 1, playedUci: 'e2e4', elapsedMs: 9000, sessionWeakQueue: [] });
      const graded = { ...rep, nodes: { ...rep.nodes, [rep.rootFen]: { ...root, card: out.card! } } };

      const result = await syncWithServer('', { fetchFn: echoServer(() => saveRepertoire(graded)) });
      const stored = await getRepertoireById('a');
      expect(stored!.nodes[rep.rootFen]!.card!.reps).toBe(1);
      expect(result.repertoires.find((r) => r.id === 'a')!.nodes[rep.rootFen]!.card!.reps).toBe(1);
      expect((await getAllRepertoires()).map((r) => r.id)).toEqual(['a', 'b']);
    });

    it('does not bring back a repertoire deleted meanwhile, nor lose its deletion time', async () => {
      await saveRepertoire(make('a'));
      await syncWithServer('', { fetchFn: echoServer(() => deleteRepertoire('a')) });
      expect(await getAllRepertoires()).toEqual([]);
      expect((await getDeletedRepertoires())['a']).toBeGreaterThan(0);
    });

    it('keeps a repertoire created and a book indexed meanwhile', async () => {
      const book: PersonalBook = {
        id: 'x', username: 'x', platform: 'lichess', color: 'w', totalGamesIndexed: 1,
        sealedArchiveMonths: [], lastSyncedTimestampMs: 1, nodes: {},
      };
      await savePersonalBook(book);
      const meanwhile = async () => {
        await saveRepertoire(make('new'));
        await savePersonalBook({ ...book, totalGamesIndexed: 2 });
      };
      await syncWithServer('', { fetchFn: echoServer(meanwhile) });
      expect((await getAllRepertoires()).map((r) => r.id)).toEqual(['new']);
      expect((await getPersonalBook('x'))!.totalGamesIndexed).toBe(2);
    });
  });

  describe('edit history', () => {
    it('stamps changed and removed comments, and only those', async () => {
      const rep = await saveRepertoire(compilePgnToRepertoire('1. e4 { a } e5 { b } 2. Nf3 *', 'C', 'w', { id: 'c' }));
      const withComment = (comment: string | undefined) => {
        const root = rep.nodes[rep.rootFen]!;
        const { comment: _old, ...edge } = root.edges[0]!;
        return { ...rep, nodes: { ...rep.nodes, [rep.rootFen]: { ...root, edges: [comment ? { ...edge, comment } : edge] } } };
      };
      const before = Date.now();
      const edited = await saveRepertoire(withComment('new'));
      expect(edited.nodes[rep.rootFen]!.edges[0]!.commentAt).toBeGreaterThanOrEqual(before);
      const untouched = Object.values(edited.nodes).flatMap((n) => n.edges).filter((e) => e.san !== 'e4');
      expect(untouched.every((e) => e.commentAt === undefined)).toBe(true);

      const again = await saveRepertoire(edited);
      expect(again).toEqual(edited);
      const removed = await saveRepertoire(withComment(undefined));
      expect(removed.nodes[rep.rootFen]!.edges[0]).not.toHaveProperty('comment');
      expect(removed.nodes[rep.rootFen]!.edges[0]!.commentAt).toBeGreaterThanOrEqual(before);
    });

    it('does not replace an edited Smith-Morra starter whose Siberian Trap line was deleted', async () => {
      await ensureSeedRepertoiresLoaded();
      const morra = (await getRepertoireById('seed-smith-morra-gambit'))!;
      const nodes = Object.fromEntries(
        Object.entries(morra.nodes).map(([fen, n]) => [fen, { ...n, edges: n.edges.filter((e) => e.san !== 'Qh2#') }]),
      );
      await saveRepertoire({ ...morra, name: 'My Morra', nodes, deletedEdges: { 'fen|c7h2': 1 } });
      await ensureSeedRepertoiresLoaded();
      expect((await getRepertoireById('seed-smith-morra-gambit'))!.name).toBe('My Morra');
    });
  });

  describe('deletions', () => {
    const jsonResponse = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

    it('remembers a deleted repertoire and sends the deletion on sync', async () => {
      const rep = compilePgnToRepertoire('1. e4 *', 'Doomed', 'w', { id: 'doomed' });
      await saveRepertoire(rep);
      const before = Date.now();
      await deleteRepertoire('doomed');
      const deleted = await getDeletedRepertoires();
      expect(deleted.doomed).toBeGreaterThanOrEqual(before);

      const fetchFn = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({ repertoires: [], deletedRepertoires: deleted, syncedAt: 5 }),
      );
      const result = await syncWithServer('http://localhost:8000', { fetchFn });
      const sent = JSON.parse(String(fetchFn.mock.calls[0]![1]?.body)) as SyncPayload;
      expect(sent.deletedRepertoires).toEqual(deleted);
      expect(result.deletedRepertoires).toEqual(deleted);
    });

    it('removes a repertoire that was deleted on another device and remembers that deletion', async () => {
      const keep = compilePgnToRepertoire('1. e4 *', 'Keep', 'w', { id: 'keep' });
      const gone = compilePgnToRepertoire('1. d4 *', 'Gone', 'w', { id: 'gone' });
      await saveRepertoire(keep);
      await saveRepertoire(gone);

      const fetchFn = vi.fn(async () =>
        jsonResponse({ repertoires: [keep], deletedRepertoires: { gone: 9_999_999_999_999 }, syncedAt: 5 }),
      );
      const result = await syncWithServer('http://localhost:8000', { fetchFn });

      expect(result.repertoires.map((r) => r.id)).toEqual(['keep']);
      expect((await getAllRepertoires()).map((r) => r.id)).toEqual(['keep']);
      expect(await getDeletedRepertoires()).toEqual({ gone: 9_999_999_999_999 });
    });

    it('keeps a local repertoire the server still returned, even if it was once deleted', async () => {
      const rep = compilePgnToRepertoire('1. e4 *', 'Back again', 'w', { id: 'back' });
      await saveRepertoire(rep);
      const fetchFn = vi.fn(async () =>
        jsonResponse({ repertoires: [rep], deletedRepertoires: { back: 1 }, syncedAt: 5 }),
      );
      await syncWithServer('http://localhost:8000', { fetchFn });
      expect((await getAllRepertoires()).map((r) => r.id)).toEqual(['back']);
    });

    it('treats a repertoire saved or restored after its deletion as re-created', async () => {
      const rep = compilePgnToRepertoire('1. e4 *', 'Phoenix', 'w', {
        id: 'phoenix',
        now: new Date('2026-01-01T00:00:00.000Z'),
      });
      await saveRepertoire(rep);
      await deleteRepertoire('phoenix');
      const { phoenix: deletedAt } = await getDeletedRepertoires();

      const saved = await saveRepertoire(rep);
      expect(saved.updatedAt).toBeGreaterThan(deletedAt!);

      await deleteRepertoire('phoenix');
      const { phoenix: deletedAgain } = await getDeletedRepertoires();
      const [restored] = await importBackupJson(JSON.stringify({ repertoires: [rep] }));
      expect(restored!.updatedAt).toBeGreaterThan(deletedAgain!);
      expect((await getRepertoireById('phoenix'))!.updatedAt).toBe(restored!.updatedAt);
    });

    it('stores untouched starter repertoires as older than any deletion', async () => {
      const seeds = await ensureSeedRepertoiresLoaded();
      expect(seeds.every((r) => r.updatedAt === SEED_UPDATED_AT)).toBe(true);
    });

    it('brings deleted starters back on a deliberate reset', async () => {
      await ensureSeedRepertoiresLoaded();
      await deleteRepertoire('seed-scotch-gambit');
      const { 'seed-scotch-gambit': deletedAt } = await getDeletedRepertoires();
      const after = await resetSeedRepertoires();
      const scotch = after.find((r) => r.id === 'seed-scotch-gambit');
      expect(scotch!.updatedAt).toBeGreaterThan(deletedAt!);
    });

    it('keeps move deletions and addition times when a stale copy is saved over the stored one', async () => {
      const rep = compilePgnToRepertoire('1. e4 e5 2. Nf3 *', 'Edits', 'w', { id: 'edits' });
      await saveRepertoire(rep);
      // The stored copy knows about a deleted move; the app saves an older object that doesn't.
      const withDeletion: Repertoire = { ...rep, deletedEdges: { 'some-fen|d2d4': 1234 } };
      await saveRepertoire(withDeletion);
      const stale = await saveRepertoire({ ...rep, updatedAt: rep.updatedAt + 1 }); // without the deletion
      expect(stale.deletedEdges).toEqual({ 'some-fen|d2d4': 1234 });

      // A move the stored copy didn't have is stamped with the time it was added; existing moves aren't.
      const root = rep.nodes[rep.rootFen]!;
      const d4Fen = normalizeFen('rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1');
      const withD4: Repertoire = {
        ...rep,
        nodes: {
          ...rep.nodes,
          [rep.rootFen]: {
            ...root,
            edges: [
              ...root.edges,
              { uci: 'd2d4', san: 'd4', nextFen: d4Fen, nags: [], annotations: { arrows: [], circles: [] } },
            ],
          },
          [d4Fen]: { fen: d4Fen, turn: 'b', edges: [] },
        },
      };
      const before = Date.now();
      const saved = await saveRepertoire(withD4);
      const savedRoot = saved.nodes[rep.rootFen]!;
      expect(savedRoot.edges.find((e) => e.uci === 'd2d4')!.addedAt).toBeGreaterThanOrEqual(before);
      expect(savedRoot.edges.find((e) => e.uci === 'e2e4')!.addedAt).toBeUndefined();

      // Saving the app's copy (without the stamp) again keeps the stamp.
      const again = await saveRepertoire(withD4);
      expect(again.nodes[rep.rootFen]!.edges.find((e) => e.uci === 'd2d4')!.addedAt).toBe(
        savedRoot.edges.find((e) => e.uci === 'd2d4')!.addedAt,
      );
    });

    it('bumps addedAt past deletedEdges tombstone when restoring a backup or re-adding in the same ms (P0-2)', async () => {
      const rep = compilePgnToRepertoire('1. e4 (1. d4) *', 'RestoreTest', 'w', { id: 'restore-tomb' });
      const root = rep.nodes[rep.rootFen]!;
      const d4Edge = root.edges.find((e) => e.uci === 'd2d4')!;
      const oldBackupRep: Repertoire = {
        ...rep,
        nodes: {
          ...rep.nodes,
          [rep.rootFen]: {
            ...root,
            edges: root.edges.map((e) => (e.uci === 'd2d4' ? { ...e, addedAt: 1_000 } : e)),
          },
        },
      };
      // Current stored copy deleted d2d4 at a future/same-ms timestamp.
      const deletedAt = Date.now() + 5_000;
      const afterDelete: Repertoire = {
        ...rep,
        nodes: {
          ...rep.nodes,
          [rep.rootFen]: { ...root, edges: root.edges.filter((e) => e.uci !== 'd2d4') },
        },
        deletedEdges: { [`${rep.rootFen}|${d4Edge.uci}`]: deletedAt },
        updatedAt: deletedAt,
      };
      await saveRepertoire(afterDelete);

      // Restoring the older backup (where d2d4 had addedAt = 1000 <= deletedAt) must bump addedAt > deletedAt.
      const [restored] = await importBackupJson(JSON.stringify({ repertoires: [oldBackupRep] }));
      const restoredD4 = restored!.nodes[rep.rootFen]!.edges.find((e) => e.uci === 'd2d4')!;
      expect(restoredD4.addedAt).toBeGreaterThan(deletedAt);
    });
  });

  it('syncs lichessToken bidirectionally between localStorage and backend', async () => {
    setLichessToken('lip_local_token');
    try {
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const sent = JSON.parse(String(init?.body)) as SyncPayload;
        expect(sent.lichessToken).toBe('lip_local_token');
        const responsePayload: SyncPayload = {
          repertoires: [],
          syncedAt: 1_900_000_000_000,
          lichessToken: 'lip_server_synced_token',
        };
        return new Response(JSON.stringify(responsePayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const merged = await syncWithServer('http://localhost:8000', { fetchFn: fetchMock });
      expect(merged.lichessToken).toBe('lip_server_synced_token');
      expect(localStorage.getItem(LICHESS_TOKEN_STORAGE_KEY)).toBe('lip_server_synced_token');
    } finally {
      setLichessToken('');
    }
  });
});

describe('saving from an outdated copy', () => {
  const rep = compilePgnToRepertoire('1. e4 e5 2. Nf3 *', 'Stale', 'w', { id: 'stale' });
  const root = rep.nodes[rep.rootFen]!;
  const withCard = (reps: number, lastReviewMs: number) => ({
    ...rep,
    nodes: { ...rep.nodes, [rep.rootFen]: { ...root, card: { ...root.card!, reps, lastReviewMs } } },
  });
  const storedReps = async () => (await db.repertoires.get('stale'))!.nodes[rep.rootFen]!.card!.reps;

  it('keeps the later review, whichever copy is saved last', async () => {
    await saveRepertoire(withCard(5, 5000));
    await saveRepertoire(withCard(1, 1000));
    expect(await storedReps()).toBe(5);
    await saveRepertoire(withCard(6, 6000));
    expect(await storedReps()).toBe(6);
  });

  it('but restoring a backup brings its own cards back', async () => {
    await saveRepertoire(withCard(5, 5000));
    await importBackupJson(JSON.stringify({ repertoires: [withCard(1, 1000)] }));
    expect(await storedReps()).toBe(1);
  });
});
