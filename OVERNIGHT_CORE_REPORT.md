# Overnight Core Report (`feat/overnight-core`)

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

## Unresolved Edge Cases

None yet.
