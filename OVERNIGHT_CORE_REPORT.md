# Overnight Core Report (`feat/overnight-core`)

## Final Summary

All phases are done. Every finding in the audit below is fixed, except where "Decisions to review" says otherwise.

| Check | Before | After |
| --- | --- | --- |
| Vitest | 216 | 369 passing |
| Pytest | 33 | 94 passing |
| Playwright (existing suite) | not run | 21 passing, 7 skipped by the suite itself (device-specific) |
| `tsc -b`, `oxlint`, production build | clean | clean |

Line coverage was not measured: no coverage tool is installed, and `node_modules` is shared with the UI checkout.
All tests run offline. Lichess was contacted exactly three times, for the fixtures.

Also checked by hand:

- The 16 new engine, drill and sync regression tests fail on the original source files, so they do detect the bugs.
- A full Smith-Morra import (984 new positions, 23 transpositions merged) came back identical from the real sync server.
- `feat/overnight-ui` at `d4d028e` merged with this branch passes all 375 tests, and passes them again with the UI's
  importer switched to core (see below).

### Files

- **New, backend:** `lichess_proxy.py`, `test_lichess_proxy.py`
- **New, core:** `src/types/contracts.ts`, `src/core/lichessGate.ts`, `src/core/studyImport/` (`studyParser`, `studyPruner`,
  `studyMerger`, `studyPresets`, `studyClient`, `studyId`, `annotations`)
- **New, tests:** `tests/core/studyImport/`, `tests/core/contracts.test.ts`, three real studies in `tests/fixtures/studies/`
- **Changed:** `backend/main.py`, `src/core/` (`types`, `pgnCompiler`, `drillEngine`, `lichessAutoBuilder`,
  `personalBookEngine`, `gameIndexer`, `stockfishDiffEngine`), `src/db/` (`dexie`, `syncClient`), `src/workers/pgnIndexer.worker.ts`
- **`.gitattributes`** (new, repo root) keeps the study fixtures byte-exact. No UI-owned file was touched.

### Fixes that matter most

- **Games were counted twice.** Every Chess.com sync counted the current month again (H1). Now counted by game id.
- **Games were skipped for good** after a broken Lichess download (H2), a crashed indexing worker (H4) or a sync between two
  devices (H5).
- **Reviews and edits got lost** if made while a sync was running (Y1). Edited comments could revert (Y2).
- **The auto-builder overwrote your notes** on a move it rebuilt (V3), and could add a second first move (V5).
- **The engine could hang or show the previous position's result** when navigating quickly (S1, S3, S5).
- Found after the audit: deleting the Siberian Trap line from the Smith-Morra starter made the next app start replace the whole
  repertoire with a fresh copy.

## Decisions to review

1. **Default sample floor.** The contract says 500. Core uses 500 when a config doesn't set one, but the builder still starts at
   1,000 because two UI-owned tests expect it. To change it, set `DEFAULT_MIN_CANDIDATE_GAMES` and update those tests.
   The floor no longer shrinks with depth, so rare lines end earlier than before.
2. **Smith-Morra preset.** 34 of its 38 chapters start from a custom position. With the contract's default
   (`includeCustomStartFens: false`) only 2 useful chapters remain. `suggestImportOptions()` turns the option on for such studies.
3. **Your own bad moves are not imported.** Moves for your side marked `?` or `??` are dropped, as is `?!` unless it is the author's
   main move. The drill accepts every repertoire move as correct, so `8. Qe2? (8. h3!)` would otherwise teach both.
   The drill also stops accepting such side lines in existing repertoires.
4. **"Use study's move" deletes your old line**, including cards of positions only it led to, like deleting a move by hand does.
   `droppedReviewedCardsCount` says how many reviewed cards that cost; worth a warning in the UI. All other choices keep every card.
5. **Two existing tests asserted bugs** and were changed: `toNormalizedFen` keeping an unusable en-passant square, and sync
   combining the sealed months of two devices.
6. **The sync server is open to any website.** `GET /api/sync` returns the Lichess token and allows every origin, so any page open in
   your browser can read it while the server runs. It was like that before and phones on the LAN rely on it, so it is unchanged.
   Use a token without scopes.

## Morning merge with `feat/overnight-ui`

1. `git merge feat/overnight-ui`. The only conflict is `src/types/contracts.ts`: keep core's version (`git checkout --ours` when merging
   into this branch). It works as it is at this point.
2. Restart the backend. `httpx` moved from the dev requirements to `requirements.txt`.
3. In `src/hooks/useStudyImporter.ts`, replace the `@MERGE_SWAP_TO_CORE` parts and delete the helpers that become unused:

```ts
import { sharedLichessGate } from '../core/lichessGate';
import {
  commitStudyMerge,
  createEmptyRepertoire,
  fetchLichessStudy,
  parseStudyPgn as parseCoreStudyPgn,
  previewStudyMerge,
} from '../core/studyImport';

export const getLichessCooldownRemainingMs = (): number => sharedLichessGate.cooldownRemainingMs;

export const fetchStudyPgn = (studyId: string, opts: FetchStudyPgnOptions = {}) => fetchLichessStudy(studyId, opts);

export const parseStudyPgn = (rawPgn: string, studyId = 'pasted-pgn', sourceUrl = ''): ParsedStudy => {
  const parsed = parseCoreStudyPgn(rawPgn, { studyId });
  return { ...parsed, sourceUrl: sourceUrl || parsed.sourceUrl || 'pasted://pgn' };
};

const emptyTarget = (options: StudyImportOptions, name = ''): Repertoire =>
  createEmptyRepertoire({ id: globalThis.crypto.randomUUID(), name, side: options.repertoireSide });

export const computeStudyMergePreview = (
  study: ParsedStudy,
  existingRepertoire: Repertoire | null,
  options: StudyImportOptions,
  personalBook?: PersonalBook | null,
): StudyMergePreview =>
  previewStudyMerge(existingRepertoire ?? emptyTarget(options), study, options, { personalBook });

export function applyStudyMerge(
  study: ParsedStudy,
  targetRepertoire: Repertoire | null,
  newRepertoireName: string,
  options: StudyImportOptions,
  resolvedConflicts: readonly RepertoireConflict[],
  personalBook?: PersonalBook | null,
  now: Date = new Date(),
): StudyImportApplyResult {
  const target = targetRepertoire ?? emptyTarget(options, newRepertoireName.trim() || `Study ${study.studyId}`);
  const { repertoire, summary, newTrainableNodes } = commitStudyMerge(target, study, options, resolvedConflicts, {
    personalBook,
    now,
  });
  const { conflicts, studyId: _studyId, ...counts } = summary;
  return {
    ...counts,
    repertoire,
    newlyAddedTrainableNodes: newTrainableNodes,
    newCardsQueuedCount: newTrainableNodes.length,
    conflictsResolvedCount: conflicts.length,
  };
}
```

Good to know while wiring things up:

- `chapterIndex` is 0-based in both branches. `startingFen` is a full FEN in core, not a normalized key.
- A position can have several conflicts (one per study move). Identify them with `conflictKey`, not by FEN alone.
- `fetchLichessStudy` throws `StudyFetchError` (with a `code`) or `LichessRateLimitError` (with `retryAfterMs`).
- `streamChessComArchives` and `streamLichessPersonalGames` take `minDateMs` and `minRating` (the opponent's rating). They decide what is
  *stored*, and sealed months are never fetched again. Don't connect the new view filters in My Games to them; use them for a separate
  book, and `sameIndexFilters` to tell whether a stored book fits.
- `scanPersonalBookForVenomTasks` takes `{ maxTasks, minGames, signal }`.
- `compareMoves` rejects with an `AbortError` when a newer comparison replaces it. `DrillArena` already ignores outdated requests.
- Core has no `sharpnessWeight`; the UI's own re-ranking stays as it is.

## Unresolved Edge Cases

No test is skipped and nothing hit the four-attempt limit. Known limits:

- **Lichess sync with only some time controls selected** still moves the sync position past the games it left out, so selecting all
  time controls later doesn't fetch them. The speed filter lives in `PersonalBookStudio.tsx`.
- **Annotations removed on one device** come back if another device still has them. Sync only knows deletions of moves and comments.
- **Very large studies** take about half a second to parse on the main thread (Najdorf, 220 KB: 0.65 s).

## Initial Audit

Baseline before any change: `tsc -b` clean, 216 vitest tests and 33 pytest tests passing.
Every finding below was read out of the code; none of them was covered by a failing test.
IDs are referenced again in the final summary.

### 1. 4-field FEN normalization

- **F1 (bug):** `toNormalizedFen` (`src/core/types.ts`) only splits off the clocks and keeps *any* en-passant square, legal or not. `normalizeFen` (`pgnCompiler.ts`) does it right, and the comment in `types.ts` wrongly says one is an alias of the other. Used for the explorer cache key, `findSanPathToFen`, and the UI's `repertoireEdits.ts`, so the same position could get two keys.
- **F2 (bug):** `drillBoardFen` builds its lookup key with a raw field slice, so a FEN with a pseudo en-passant square falls back to move number 1.

### 2. Lichess auth, queue, 429

- **L1 (missing):** no server proxy for `/api/lichess/study/*` or `/api/lichess/explorer/*`, no server queue, no cooldown, no study cache.
- **L2 (gap):** the single-concurrency queue is per `LichessExplorerQueue` instance and covers the explorer only. Studies (and the game export) would run in parallel with it.
- **L3 (bug):** after the last 429 retry the queue throws and the *next* queued request goes out at once; the 60 s cooldown isn't remembered.
- **L4 (gap):** cached positions wait behind a running 60 s cooldown.
- **L5 (bug):** the cache key ignores `moves`, so a short cached answer is served to a caller that asked for more moves.
- **L6 (gap):** the Lichess game export fails outright on 429.

### 3. Personal game harvester

- **H1 (bug, wrong data):** the current Chess.com month is re-fetched on every sync and all its games are indexed again, so its games are counted twice, three times, ... The same happens to every month when the UI un-seals months after a partial time-control sync.
- **H2 (bug, data loss):** Lichess streams newest-first, and `lastSyncedTimestampMs` becomes the newest game. If the stream breaks, all older games are skipped for good.
- **H3 (bug):** the Lichess cursor uses `lastMoveAt`, but `since` filters on `createdAt`. After a long correspondence game, games started meanwhile are skipped.
- **H4 (bug, data loss):** months are sealed while indexing runs. If the worker dies before its snapshot, those months are sealed without data.
- **H5 (bug, data loss):** sync unions `sealedArchiveMonths` of two devices but keeps the nodes of only one, so months the kept copy never indexed become sealed (`backend/main.py` and `syncClient.ts`).
- **H6 (bug):** after a worker load error, `finish()` posts to the dead worker and never settles; the UI keeps spinning.
- **H7 (missing):** no `minDateMs` / `minRating` filters.

Sequential newest-to-oldest fetching, NDJSON line streaming and the ply-30 cap are correct.

### 4. Venom Auto-Builder

- **V1 (contract):** `computeEffectiveMinGames` halves the floor per ply down to 100 games; the contract asks for a hard floor (default 500). In the offline fallback a *single* personal game (scaled to 200) passed that gate.
- **V2 (bug):** `rankCandidates` takes `max(evalCp)` as the best move, but `evalCp` is White's view, so for Black the worst move counted as best. It also skips the sample gate.
- **V3 (bug, data loss):** when the best move already exists in the repertoire its edge is *replaced*: comment, NAGs, arrows and `addedAt` are lost.
- **V4 (bug):** the returned repertoire drops `deletedEdges` and any other extra field.
- **V5 (gap):** stem locking only applies when the caller passes `lockedStem` or uses `tabiya` mode. With only an `anchorFen` the trunk isn't locked; with no anchor the builder starts at the root and can add a second root move; `fill-gaps` without an anchor scans from the root.
- **V6 (bug):** a name match ("Najdorf", "Morra", ...) forces that opening's moves into a repertoire that plays something else.
- **V7 (gap):** a move the engine was asked about but couldn't evaluate passes the soundness gate as "0 cp lost".
- **V8 (bug):** `fill-gaps` proposes a new reply when the position is already covered through another move order.

Bayesian (`k = 500`) + Wilson smoothing, `1 - drawRate`, `|PV1 - PV2|` and the `maxEvalDropCp` gate are correct.

### 5. Personal book scanner

- **P1 (bug):** `unpunished-opponent-mistake` also fires on a high node evaluation or a root cliff, even if the player's own move is fine, and recommends the highest *Venom* move, not the refutation.
- **P2 (bug):** `dry-habit-upgrade` can replace a move that scores 55 %+ or suggest one with a lower win rate.
- **P3 (gap):** the scan is unbounded: no task cap, no `minGames` option, no abort.

### 6. FSRS second chance

- **D1 (bug):** weak-queue entries are matched by FEN only. The same position in two repertoires shares one entry, so passing one can unlock the other.
- **D2 (gap):** a miss on the *first* try of a re-drill doesn't reset the streak until the second try is graded.

Good/Easy boundaries, `AssistedRecall`, the 1 / 2 cold-pass rules and the session lock are correct and tested.

### 7. Stockfish worker and 4-ply diff

- **S1 (bug, hang):** if a third position arrives while the second is still waiting for the first to stop, the second promise never settles.
- **S2 (bug):** `AbortSignal` is only checked before the search starts; aborting a running search does nothing.
- **S3 (bug, wrong data):** a superseded `compareMoves` goes on with an empty result (no refutation, 0.00) *and* starts its second search, which cancels the newer position's search.
- **S4 (bug):** a one-off `multiPv: 1` search leaves the engine at MultiPV 1 for every later search.
- **S5 (gap):** late `info` / `bestmove` lines of an old search can be booked on the new one.
- **S6 (bug):** the move diff and the live engine panel share one bridge and cancel each other.
- **S7 (gap):** if the engine script fails to load, or on `terminate()`, pending searches never settle.

### 8. Sync

- **Y1 (bug, data loss):** edits and reviews made while a sync request is in flight are overwritten by the server's answer.
- **Y2 (bug):** comment conflicts are settled alphabetically, so an edited comment can revert (`"A"` even beats `"A | B"`).
- **Y3 (gap):** `GET /api/sync` reads its tables in separate transactions and can mix two states.

### 9. Study import

- **I1 (missing):** parser, pruner, merger, presets and client don't exist. `compilePgnToRepertoire` can't be reused: it merges all chapters, ignores orientation and chapter titles, and fails the whole import on one bad move.
