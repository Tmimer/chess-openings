# VenomRep — Adversarial E2E QA & Live Black-Box Bug Report

**Date:** 2026-12-19  
**Target:** Live merged app (`Vite 8.3.8` dev server on `http://localhost:5173` + `uvicorn` FastAPI backend on `http://127.0.0.1:8000`)  
**Environment Notes:**
- `LICHESS_API_TOKEN` was **unset** in environment and no `.env` file existed in root or `backend/`.
- Port `8000` was already bound by an existing `uvicorn` process (`PID 9684`, started after the merge; verified via `backend/server.log` handling live `/api/lichess/study/...`, `/api/health`, and `POST /api/sync` requests with `HTTP 200`).
- Zero browser `console.error` exceptions occurred during the run, and Vite served `COOP: same-origin` / `COEP: credentialless`, allowing multi-threaded Stockfish 19 Lite NNUE WASM (`stockfish-19-lite.js`) to boot cleanly.

---

## Fix Status

All P0, P1 and P2 findings were checked against the code and confirmed, except P2-7 item 7, which could not be reproduced. All confirmed findings are fixed in `644f45d`. None of them had been fixed by the earlier commits `187b37b`, `9bcca80` and `dc39f84`.

- The new regression tests were also run against the code before the fix, where those for the P0 and P1 findings fail.
- Checks after the fix: `tsc --noEmit`, `npm run build`, lint, 516 unit tests, 134 backend tests and 38 browser tests (10 more apply to one screen size only and are skipped on the other) pass.
- A backend that was started before `dc39f84` has to be restarted to get the changes to `backend/`.

The scorecard and the descriptions below are those of the original run; file and line numbers refer to the code before the fix.

---

## Torture-Test Scenario Scorecard (Original Run)

| # | Scenario | Verdict | Critical Findings |
|---|---|---|---|
| 1 | Real Lichess Study Import (`eiZ1Cmyl`, `j43moXo6`, messy PGN, Conflict Resolver, reload) | **PARTIAL FAIL** | Both real studies fetched `HTTP 200` via `/api/lichess/study/...`; Najdorf Ch. 1/6/7/8 auto-unchecked; Conflict Resolver (`Keep Mine`/`Use Study`/`Keep Both`) & reload passed. **Failed:** `j43moXo6` (Black) created as **White** (P1-4); Step 4 `Confirm` skipped & reset to Step 1 on new repertoire (P2-3); valid pasted theory PGN auto-flagged `Model Game` (P1-9); `Study Notation` flattens nested RAVs out of order (P1-10). |
| 2 | Zero-Hint Blitz Drill & FSRS Second-Chance Queue | **PARTIAL FAIL** | Zero-Hint board dots/shapes, origin-only 1st-miss pulse, 2nd-miss forced physical play + green arrow + comment + `[%cal]`/`[%csl]` reveal, 2-pass streak reset, and study re-import/reload FSRS preservation passed. **Failed:** Variation Tree sidebar stays open exposing answers/comments (P1-2a); `Why?` reveals book answer on 1st miss (P1-2b); `Engine Lines` arrows leak into drills (P1-2c); cold re-drills re-grade FSRS and graduate missed cards to `Review` (P1-3); inconsistent `Due` counts (P1-8). |
| 3 | Stockfish WASM 4-Ply Visual Diff & Rapid Arrow-Key Stress | **FAIL** | Stockfish 19 Lite WASM booted cleanly; 15× rapid `ArrowLeft`/`ArrowRight` stress passed with zero stale arrows or crashes. **Failed:** 4-ply square-diff overlay labels (`gained-control` vs `lost-control`) are **inverted** (P1-1); red refutation arrow (`PV[0]`) draws on pre-mistake board pointing at empty square (P1-5). |
| 4 | Venom Auto-Builder & Lichess Explorer Auth Check | **FAIL** | Smith-Morra Tabiya (`1.e4 c5 2.d4 cxd4 3.c3 dxc3 4.Nxc3`) auto-locked at `4.Nxc3` and from root; 401 token warning UI clear. **Failed:** Sticky 401 fallback corrupts `Masters (OTB)` into **`Pick 4713.8%`** with synthetic `[14000, 2200, 1400]` counts (P0-2); frontend bypasses `/api/lichess/explorer/...` proxy causing `HTTP 401` (P0-3); fallback cards display unlabeled fake game counts (P1-7). |
| 5 | Personal Game Harvester & FastAPI Sync Check | **FAIL** | Chess.com fetched strictly sequentially (`maxConcurrentInFlight: 1`) with sealed-month caching; Lichess NDJSON streamed cleanly; `POST /api/sync` returned `HTTP 200` and survived hard reload. **Failed:** `Download .json` and `Generate JSON` **freeze the browser tab** on the ~86 MB personal book payload (P0-1); `Venom Upgrades & Leaks Queue` hangs permanently in `Scanning...` post-harvest (P0-4); `Date Range` ignored on harvest & totals (P1-6); `SF + Personal` column header stuck when switched to `Masters` (P2-5). |
| 6 | Desktop (`1440×900`) & Mobile (`390×844`) UX Polish Audit | **FAIL** | Page-level horizontal overflow passed at both viewports and mobile tap-to-move passed. **Failed:** Widespread `<44px` mobile touch targets across every view/modal (P2-1); desktop `PGN Import / Export` 2-col collision in `410px` sidebar (P2-2); dead `Variation Tree & PGN` desktop button + mobile tab side-effect (P2-4); `MoveDiffDrawer` mobile visual anomaly & inline panels ignoring `Escape` (P2-6). |

---

## P0 — Broken / Crashes / Fake Stubs

### [FIXED] P0-1: `Download .json` and `Generate JSON` Freeze / Hang the Browser Tab on Real Personal Book (~86 MB Payload)
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The whole backup was one pretty-printed string, made on the main thread, and then put into a text box.
- **Fix:** A worker writes the backup in small pieces (`src/db/backup.ts`, `src/workers/backup.worker.ts`). Backups over 2 MB never enter the text box. "Restore from file" reads a file of any size. Measured with a 95.9 MB backup on the production build: download in 1.2 s, longest block of the page 18 ms; restore in 2.2 s, longest block 0.5 s.
- **Regression Test:** `src/db/backup.test.ts`, `src/App.test.tsx` ("a big backup"), `tests/e2e/qa-regressions.spec.ts` (30 MB download)
- **Exact Repro Steps:**
  1. Go to `My Games & Leaks`, enter Chess.com username `MagnusCarlsen`, and click `Stream Full History` (indexes `9,964` games across White + Black `PersonalBook`s -> `5,007` White games; serialized sync payload is `86,359,442` bytes / ~86.3 MB).
  2. Open `Backup and Server Settings` (gear icon in top bar).
  3. Click **`Download .json`** (or click **`Generate JSON`** in a fresh tab).
- **Expected Behavior:** `Download .json` streams/downloads a backup `.json` file without blocking the UI thread, and JSON restore accepts a file upload (`<input type="file">`) for large backups.
- **Actual Behavior:** Clicking either `Download .json` or `Generate JSON` completely freezes the renderer tab (`OP_TIMEOUT` on the click and on subsequent `page.reload()`, requiring tab recovery). Additionally, `JSON Backup Export / Restore` only offers a `<textarea>` + `Restore JSON` button (no `<input type="file">` file picker), making restoring a real Personal Book backup impossible via UI.
- **Console / Network Errors:** Renderer main-thread hang (`OP_TIMEOUT`); `POST /api/sync` earlier returned `HTTP 200` with `content-length: 86359442` (~86.3 MB uncompressed JSON).
- **Likely File / Component Responsible:**
  - `src/db/syncClient.ts` (`exportBackupJson`, lines 267–280): calls `JSON.stringify(backup, null, 2)` on all `repertoires` + full `personalBooks` (pretty-printing expands ~86 MB to >120 MB synchronously on the main thread).
  - `src/App.tsx` (`handleExportBackup` lines 524–534, `handleDownloadBackupFile` lines 536–551, `<textarea>` lines 975–982): even `handleDownloadBackupFile` calls `setBackupJsonText(json)`, stuffing the entire >120 MB string into a React-controlled `<textarea>` and locking Blink's layout engine.

---

### [FIXED] P0-2: Sticky 401 Fallback Corrupts Subsequent `Masters (OTB)` Builds & Produces Absurd `Pick 4713.8%`
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The "Lichess refused" flag was never cleared, so later builds kept using estimates. Pick rates divided those estimates by a total read separately from the cache.
- **Fix:** The flag is cleared when a run starts and when the database changes. Pick rates are computed from the same answer as the candidates, so they cannot exceed 100 %.
- **Regression Test:** `src/components/builder/builderSafety.test.tsx` ("after a 401 from Lichess")
- **Exact Repro Steps:**
  1. With no Lichess API token set, open `Venom Builder` on `Smith-Morra Gambit (White)` (`1.e4 c5 2.d4 cxd4 3.c3 dxc3 4.Nxc3`).
  2. Keep `Opening Database: Lichess players` and click `Start Cyborg Mode` -> triggers `HTTP 401` and activates `401 Fallback`.
  3. Click `Reset Configuration` (or go back to config), switch `Opening Database` to **`Masters (OTB)`** (which returns `HTTP 200` without auth), and run `Start Cyborg Mode` on `4.Nxc3 4...Nc6` or `4...e6` (min `250` or `1,000` games).
- **Expected Behavior:** Switching to `Masters (OTB)` clears the Lichess-players 401 fallback flag and renders real OTB Masters candidates with `0% <= Pick <= 100%`.
- **Actual Behavior:** `sessionFallbackActiveRef.current` stays stuck at `true` even after `Reset Configuration` and switching to `Masters (OTB)`. Although `GET https://explorer.lichess.ovh/masters?...` returns **`HTTP 200`** and caches the real Masters parent game total (e.g., `297` games at `4.Nxc3 4...e6`, `1,177` games at `4.Nxc3 4...Nc6`), Cyborg mode still generates hardcoded synthetic fallback candidates (`14,000`, `2,200`, `1,400` games, `Draw 18.0%`) and divides those fake counts by the real cached Masters total:
  - At `4.Nxc3 4...e6` (`297` Masters games): `#1 Nf3` `2,200 games · Pick 740.7%`, `#2 Bf4` `1,400 games · Pick 471.4%`, `#3 Be2` `14,000 games · Pick 4713.8%`.
  - At `4.Nxc3 4...Nc6` (`1,177` Masters games): `#1 Nf3` `Pick 186.9%`, `#2 Bb5` `Pick 118.9%`, `#3 Bc4` `Pick 1189.5%`.
  - Even at `1.e4 1...e6` (~159,000 Masters games), synthetic `14,000 / 2,200 / 1,400` fallback data replaced real Masters data.
- **Console / Network Errors:**
  - `GET https://explorer.lichess.ovh/lichess?...` -> `HTTP 401`
  - Subsequent `GET https://explorer.lichess.ovh/masters?fen=rnbqkbnr%2Fpp1p1ppp%2F4p3%2F8%2F4P3%2F2N5%2FPP3PPP%2FR1BQKBNR+w+KQkq+-+0+1&topGames=0` -> `HTTP 200` (real response ignored by `fetchExplorerOrFallback`, yet read by `resolveCandidatePickRates`).
- **Likely File / Component Responsible:**
  - `src/components/builder/AutoBuilderModal.tsx`: `sessionFallbackActiveRef` (lines 275, 486–513, 620) is never reset when `explorerDb` changes or configuration resets; `resolveCandidatePickRates` (lines 139–174, called at line 649) divides fallback candidate `gameCount` (`14000`, `2200`, `1400`) by the real `Masters` cached `totalGames`.
  - `src/core/explorerFallback.ts` (`rankPriorVolume = [14000, 2200, 1400]`, lines 152, 194).

---

### [FIXED] P0-3: Frontend Bypasses Backend `/api/lichess/explorer/{endpoint}` Proxy, Causing `HTTP 401` and Ignoring Server `LICHESS_API_TOKEN`
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The explorer queue had the Lichess addresses built in. The backend route existed, but nothing called it.
- **Fix:** Requests go to `/api/lichess/explorer/{endpoint}` first (`src/core/backendProxy.ts`, shared with the study import). Only without a working backend do they go to Lichess directly. A browser token is sent to the backend only after it asked for one. Without a token on either side, Lichess still answers 401.
- **Regression Test:** `tests/core/explorerBackend.test.ts`, `tests/e2e/qa-regressions.spec.ts`
- **Exact Repro Steps:**
  1. Open `My Games & Leaks` or run `Venom Builder` with `Opening Database: Lichess players`.
  2. Monitor browser Network tab and `backend/server.log`.
- **Expected Behavior:** Opening Explorer queries route through the FastAPI backend proxy `GET /api/lichess/explorer/lichess` and `/api/lichess/explorer/masters` (implemented in `backend/lichess_proxy.py`), allowing server-side `LICHESS_API_TOKEN` injection and unified rate-limit gating across studies and explorer.
- **Actual Behavior:** All Opening Explorer requests bypass the backend completely and hit `https://explorer.lichess.ovh/lichess` and `https://explorer.lichess.ovh/masters` directly from the browser. Zero `/api/lichess/explorer/...` requests ever reached `uvicorn` (`backend/server.log` confirms only `/api/lichess/study/...`, `/api/health`, `/api/sync`). Every `lichess` Explorer call fails with `HTTP 401` unless a browser-local token is manually pasted, completely ignoring any `LICHESS_API_TOKEN` configured on the backend server.
- **Console / Network Errors:**
  - `GET https://explorer.lichess.ovh/lichess?fen=rnbqkbnr%2Fpppppppp%2F8%2F8%2F4P3%2F8%2FPPPP1PPP%2FRNBQKBNR+b+KQkq+-+0+1&ratings=1600%2C1800%2C2000%2C2200&speeds=blitz%2Cbullet%2Crapid&recentGames=0&topGames=0` -> **`HTTP 401`** (5 occurrences across Scenarios 3–5).
- **Likely File / Component Responsible:**
  - `src/core/lichessAutoBuilder.ts` (lines 60–61, 244–276, 307): hardcodes `LICHESS_EXPLORER_URL = 'https://explorer.lichess.ovh/lichess'` and `MASTERS_EXPLORER_URL = 'https://explorer.lichess.ovh/masters'` instead of calling `/api/lichess/explorer/{endpoint}` (contrast with `src/core/studyImport/studyClient.ts` which properly uses `/api/lichess/study/...`).

---

### [FIXED] P0-4: `Venom Upgrades & Leaks Queue` Permanently Hangs in `Scanning...` Post-Harvest (Locks Buttons & Leaks Orphaned Scans)
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The scan only ended after 40 findings, with no limit on the positions searched and no way to stop it. The download waited for it before releasing the buttons.
- **Fix:** A scan looks at the 60 most played positions and at most 6 candidates each, shows progress and findings as it goes, and has a Stop button. Leaving the view stops it. It no longer holds up the download buttons, and downloads have a Stop button too.
- **Regression Test:** `tests/core/personalScan.test.ts`, `src/components/personal/harvestProgress.test.tsx`
- **Exact Repro Steps:**
  1. Go to `My Games & Leaks`, enter Chess.com username `MagnusCarlsen`, and click `Stream Full History`.
  2. Wait for archive streaming to reach `100%` (`9,964` games processed, `5,007` White games indexed).
  3. Observe the `Venom Upgrades & Leaks Queue` panel and header action buttons for >45 seconds (also reproduces immediately on incremental re-sync when all 68 sealed months are cached).
- **Expected Behavior:** Post-harvest leak scanning finishes promptly (bounded node cap or progressive streaming updates) with a working Cancel control, and re-enables `Rescan Leaks` / `Stream Full History`.
- **Actual Behavior:** After streaming finishes (`100%`), `Venom Upgrades & Leaks Queue` stays indefinitely stuck showing `Analyzing habits...` and both **`Scanning...`** and **`Streaming History...`** buttons remain permanently disabled (>45s with 0 network traffic). Because `runTaskScan` passes no `AbortSignal` and `scanPersonalBookForVenomTasks` has no cap on nodes scanned (`maxTasks = 40` is never reached for a strong player with 73% win rate), it queues hundreds of sequential Stockfish MultiPV + candidate evaluations. The only way to unstick the buttons is switching tabs away to `Drill Arena` and back—which abandons the un-aborted Stockfish scan still churning in the background.
- **Console / Network Errors:** None (silent infinite Stockfish backlog; 0 active HTTP requests).
- **Likely File / Component Responsible:**
  - `src/core/personalBookEngine.ts` (`scanPersonalBookForVenomTasks`, lines 986–1087): iterates every node with `totalGames >= 5` with no `maxNodesScanned` limit, running multiple Stockfish searches per node until `tasks.length >= 40`.
  - `src/components/personal/PersonalBookStudio.tsx` (`runTaskScan` lines 471–522, `handleStreamFullHistory` line 736): `await runTaskScan(merged)` runs inside `handleStreamFullHistory` before `setStreaming(false)`, and passes no `AbortController`/`signal` (nor aborts on unmount).

---

## P1 — Invariant & Logic Violations

### [FIXED] P1-1: 4-Ply Visual Square-Diff Overlay Has `gained-control` and `lost-control` Labels Inverted
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The engine reports control from the view of the user's move; the legend described it from the view of the book move.
- **Fix:** The labels and colours now say what the engine means: "Control only your move gets" and "Control you give up (the book move gets it)".
- **Regression Test:** `tests/core/stockfishDiffEngine.test.ts` (the 3. Ba6 position above)
- **Exact Repro Steps:**
  1. Select `Smith-Morra Gambit (White)` and start a drill at `1. e4 c5 2. d4 cxd4` (expected book move `3. c3`).
  2. Play the blunder **`3. Ba6`** on attempt 1, then click **`Why Was My Move Bad?`**.
  3. Inspect the 4-ply PV lines (`After Ba6: 3... Nxa6 4. Qxd4 e6 5. Nc3` vs `After c3: 3... dxc3 4. Nxc3 Nc6 5. Nf3`) and the rendered square-diff overlay + legend.
- **Expected Behavior:** Squares White gains control of in the **book** line (`h4` via `5. Nf3`) should be labeled `"Control gained by the book move"` (green), while squares White loses control of after the mistake (or only controls in the mistake line) should be labeled accurately.
- **Actual Behavior:** The legend and colors are **completely backwards**:
  - `highlight-gained-control` (emerald green, labeled **`"Control gained by the book move: 6"`**) highlights **`a7, g7, b6, f6, c5, b4`** — squares attacked by `Qd4` in the **mistake** line (`3. Ba6 Nxa6 4. Qxd4`), NOT the book line!
  - `highlight-lost-control` (orange, labeled **`"Control lost after your move: 1"`**) highlights **`h4`** — the square attacked by `Nf3` in the **book** line (correctly lost after the mistake, while the green label contradicts the engine's meaning of `gained-control`).
- **Console / Network Errors:** None.
- **Likely File / Component Responsible:**
  - `src/core/stockfishDiffEngine.ts` (lines 842–854): emits `status: 'lost-control'` when `userControlsInBook && !userControlsInUser`, and emits `status: 'gained-control'` when `!userControlsInBook && userControlsInUser` (i.e. control gained by the **user's mistake**, not the book move!).
  - `src/components/board/shapes.ts` (line 107) & `src/components/drill/MoveDiffDrawer.tsx` (lines 241–253): maps `'gained-control'` to emerald green with label `'Control gained by the book move'`.

---

### [FIXED] P1-2: Three Zero-Hint Blitz Drill Spoiler Leaks
Zero-Hint Mode (`ZERO-HINT` badge ON, `Show Legal Move Hints` OFF) strips legal-move dots on piece tap and hides board `[%cal]`/`[%csl]` annotations before moving, **but leaks the exact answer through three adjacent channels:**

#### [FIXED] P1-2a: Variation Tree Sidebar Remains Open and Auto-Tracks Active Drill FEN
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The tree did not know that the board was asking for a move.
- **Fix:** The drill reports when a move is being recalled, and the tree hides its moves and comments until it is solved or revealed. "Show them anyway" opens it on request.
- **Regression Test:** `src/App.test.tsx`, `src/components/drill/DrillArena.flow.test.tsx`, `src/components/tree/VariationTree.test.tsx`
- **Exact Repro Steps:**
  1. Open `Messy Torture (White)` (or any repertoire) on desktop `1440×900` and start a Zero-Hint drill.
  2. Look at the right-hand `Variation Tree Explorer` sidebar before making a move.
- **Expected Behavior:** During active Zero-Hint recall (`awaiting` / `hint`), the tree sidebar must auto-collapse or redact candidate moves and study comments so the answer is never visible beside the board.
- **Actual Behavior:** `treeSidebarOpen` defaults to `true`, `DrillArena` continuously pushes `normalizedDisplayFen` via `onBoardFenChange`, and `VariationTree` highlights the exact current drill position along with its expected book move(s) and coaching comments (`🔥 Main push!`, `Ruy Lopez 🎯`, `Conflict 2 - Use Study`).
- **Likely File / Component Responsible:** `src/App.tsx` (lines 139, 1033–1056) and `src/components/drill/DrillArena.tsx` (lines 663–666).

#### [FIXED] P1-2b: `Why Was My Move Bad?` Enabled After 1st Wrong Attempt Reveals the Answer Before Attempt 2
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The button and the `W` key only checked that a wrong move had been played.
- **Fix:** Both stay disabled until the position is revealed or solved.
- **Regression Test:** `src/components/drill/DrillArena.flow.test.tsx`
- **Exact Repro Steps:**
  1. During a Zero-Hint drill (`Smith-Morra Gambit`, position `1.e4 c5 2.d4 cxd4`), play 1 wrong move (`3. Ba6`) to enter `Second Chance` (`phase === 'hint'`).
  2. Click **`Why Was My Move Bad?`** (or press `W`) BEFORE taking your 2nd attempt.
- **Expected Behavior:** `Why Was My Move Bad?` must remain disabled until the position is revealed (`forced`) or solved (`resolved`), so the user cannot peek at the solution during Second Chance.
- **Actual Behavior:** `Why Was My Move Bad?` is enabled immediately after attempt 1 and reveals both the exact text (`Book move: c3`) and the **green solution arrow (`c2 -> c3`)** directly on the board while still on attempt 2.
- **Likely File / Component Responsible:** `src/components/drill/DrillArena.tsx` (`whyDisabled={inSandbox || session.lastWrongUci === null}` at line 1335; `W` shortcut at line 797; `bookMoveUci` drawn whenever `showingDiff` at line 870).

#### [FIXED] P1-2c: `Engine Lines (MultiPV 3)` Draws Best-Move Arrows Onto Active Zero-Hint Drill Boards
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The engine lines had no notion of the drill phase.
- **Fix:** Analysis, arrows and panel pause while a move is asked for, and continue after the answer. The setting stays on.
- **Regression Test:** `src/components/drill/DrillArena.flow.test.tsx`
- **Exact Repro Steps:**
  1. Toggle `Engine Lines (MultiPV 3)` ON (e.g., in Sandbox Mode), then exit Sandbox back into an active Zero-Hint drill (`phase === 'awaiting'`).
- **Expected Behavior:** Active recall in Zero-Hint mode must suppress live Stockfish Multi-PV arrows and move lines (or auto-disable `Engine Lines` when returning from Sandbox to an unrevealed drill card).
- **Actual Behavior:** Stockfish continues analyzing the drill position and draws the `#1` blue best-move arrow and `#2`/`#3` pale-gray arrows directly over the Zero-Hint drill board alongside the Multi-PV eval panel.
- **Likely File / Component Responsible:** `src/components/drill/DrillArena.tsx` (lines 659, 859, 867–873, 1348–1359).

---

### [FIXED] P1-3: Same-Session Weak-Queue Cold Passes Re-Grade `ts-fsrs` and Prematurely Graduate Missed Cards to `Review`
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** Every cold pass was submitted to FSRS as another `Good` review, seconds after the `Again`.
- **Fix:** A cold pass only counts towards releasing the session lock; the schedule of the miss stays. A new miss is still graded `Again`. "Reviewed" counts positions, not attempts. (`187b37b` fixed other grading bugs, but not this one.)
- **Regression Test:** `tests/core/drillEngine.test.ts`, `tests/core/drillProtocol.fuzz.test.ts`
- **Exact Repro Steps:**
  1. Start a fresh drill on `Messy Torture (White)` (`7` New cards).
  2. Ace `2. Nf3` (`e5`) on 1st try -> card becomes `Learning 2.3d`.
  3. Full-miss `3. Bb5` (`Nc6`) twice (`Again`), pass 1st cold pass, fail 2nd cold pass (`Again`), then pass 2 consecutive cold passes to complete the session.
  4. Inspect FSRS card states in the sidebar and `Progress` tab.
- **Expected Behavior:** Mandatory same-session cold re-drills in `sessionWeakQueue` clear the session lock without re-submitting `Rating.Good` to FSRS seconds after `Rating.Again`; a card failed twice in this session must NOT graduate to `State.Review` ahead of cards aced on the 1st try.
- **Actual Behavior:** Every cold pass in `sessionWeakQueue` invokes `scheduler.next(card, now, Rating.Good)` seconds apart. After clearing its 2 cold passes, the twice-failed `3. Bb5` card (`Nc6`) graduated to **`Review (0.1d)`** (`New 0 / Learning 6 / Review 1`), while all 5 cards solved cold on the 1st try remained in **`Learning (2.3d)`** (`Reviewed: 12` for 7 positions).
- **Console / Network Errors:** None.
- **Likely File / Component Responsible:** `src/core/drillEngine.ts` (`gradeAttempt`, lines 306–315): calls `review(Rating.Good, hits)` on every `weakEntry` cold re-drill instead of keeping the `Rating.Again` FSRS schedule intact and only incrementing `consecutiveColdHits`.

---

### [FIXED] P1-4: Study Import Wizard Ignores Detected `Black` Orientation on New Repertoire Creation (`j43moXo6` Imported as `White`)
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The side came from the active repertoire and was never compared with the study.
- **Fix:** A new repertoire takes the side most chapters are written for, unless the user picked one.
- **Regression Test:** `src/components/studyImport/StudyImportModal.test.tsx`, `tests/core/studyImport/studyParser.test.ts` (with the real `j43moXo6`)
- **Exact Repro Steps:**
  1. With a White repertoire active (`Smith-Morra Gambit (White)`), open `Import Study`.
  2. Choose target `+ Create New Repertoire...`, leave the `W/B` toggle at default, and fetch Lichess study **`j43moXo6`** (Sicilian Najdorf — all 8 chapters explicitly have `[Orientation "black"]`).
  3. Notice Step 2 (`Chapter Triage`) correctly shows **`Side: Black`** on all 8 chapters. Click `Merge into Repertoire`.
- **Expected Behavior:** When creating a new repertoire from a study whose chapters are oriented `Black`, the wizard auto-selects `Black` so the new repertoire drills Black's moves.
- **Actual Behavior:** Saved **`Study j43moXo6 (White)`** (`488 positions`, `New: 168`), causing the app to drill White's moves on a Black Najdorf study.
- **Console / Network Errors:** None (`GET /api/lichess/study/j43moXo6` -> `HTTP 200`).
- **Likely File / Component Responsible:** `src/components/studyImport/StudyImportModal.tsx` (lines 63–65, 147–163): `repertoireSide` initializes from `activeRepertoire.color` (`'w'`), and `initializeTriageFromStudy()` never syncs `repertoireSide` from the parsed study's chapter `orientation` when targeting `NEW_STUDY_REPERTOIRE_ID`.

---

### [FIXED] P1-5: Red Refutation Arrow (`PV[0]`) Renders on Pre-Mistake Board, Pointing at Empty Squares
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The refutation is a move in the position after the mistake, but was drawn on the position before it.
- **Fix:** The comparison shows the board after the mistake, with the mistake highlighted.
- **Regression Test:** `src/components/drill/DrillArena.flow.test.tsx` (the red arrow must be a legal move on the board shown)
- **Exact Repro Steps:**
  1. In `Smith-Morra Gambit` drill at `1. e4 c5 2. d4 cxd4`, play blunder `3. Ba6` (piece bounces back to `f1`).
  2. Click `Why Was My Move Bad?`.
  3. Inspect the board pieces and `svg.cg-shapes` arrows.
- **Expected Behavior:** The red opponent refutation arrow (`3... Nxa6`) either displays on a post-mistake board preview (`Ba6` on `a6`) or clearly distinguishes the ghosted mistake move so the capture arrow does not point to an empty square.
- **Actual Behavior:** The board displays the **pre-mistake** FEN (`Bf1` is still on `f1`, `a6` is empty), yet draws a red capture arrow `b8 -> a6` (`cgHash="424,424,b8,a6,red"`) pointing to an empty square.
- **Console / Network Errors:** None.
- **Likely File / Component Responsible:** `src/components/drill/DrillArena.tsx` (lines 655, 867–873): `displayFen` uses pre-mistake `node.fen` while passing `refutationMoveUci: diff?.refutationMoveUci` (a legal move only *after* `userMoveUci`) directly to `buildAutoShapes`.

---

### [FIXED] P1-6: `Date Range` Filter in Personal Game Harvester Ignored by Harvest Streams and Summary Totals
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The range was not passed to the downloads, and books stored only lifetime totals, so nothing could be recounted.
- **Fix:** Books count games per month. A range starts at the beginning of a month, limits what both sites send, and shows only the games of those months. Books from before this change are downloaded again the first time a range is used. Downloads have a Stop button.
- **Regression Test:** `tests/core/personalScan.test.ts`, `src/components/personal/harvestProgress.test.tsx`
- **Exact Repro Steps:**
  1. Open `My Games & Leaks`, select `Date Range: Last 6m`, enter Chess.com username `MagnusCarlsen`, and click `Stream Full History`.
  2. After indexing finishes (`5,007` White games), toggle `Date Range` to **`Last 3m`** and inspect the summary bar and move game counts.
  3. Also enter Lichess username `thibault` with `Last 6m` selected and inspect the outgoing Lichess request URL.
- **Expected Behavior:** `Date Range` constrains (or accurately filters/recomputes) game counts & W/D/L percentages for the selected window, and does not force downloading 12 years of history when `Last 6m` is selected.
- **Actual Behavior:**
  - Chess.com still fetched **all 68 historical archives back to `2014/12`** (`9,964` games).
  - Lichess fetched `GET https://lichess.org/api/games/user/thibault?moves=true&opening=true&since=0&sort=dateAsc` (`since=0` = entire account lifetime, with no game-count cap or Cancel button).
  - Switching `Date Range` to `Last 3m` post-harvest still displayed **`5,007 personal games`** and unchanged lifetime counts (e.g., `1. e4`: `2,364 games`) because `PersonalMoveStat` only stores aggregate counts + `lastPlayedMs`, so any move played at least once in the last 3 months keeps its 12-year cumulative totals.
- **Console / Network Errors:** None.
- **Likely File / Component Responsible:** `src/components/personal/PersonalBookStudio.tsx` (lines 387–389, 665–675, 707–716, 826–840, 1577–1595).

---

### [FIXED] P1-7: Unlabeled Synthetic Game Counts on 401 Fallback Cards Impersonate Real Lichess Crowd Data
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** Estimates used the same data shape as real statistics, with made-up game counts.
- **Fix:** Estimates are marked as such, shown as "Estimated (Stockfish fallback)" without counts or rates, and never stored in a repertoire as game statistics.
- **Regression Test:** `tests/core/explorerBackend.test.ts`, `src/components/builder/builderSafety.test.tsx`, `tests/core/venomBuilder.safety.test.ts`
- **Exact Repro Steps:**
  1. Without a Lichess API token, open `Venom Builder` (`Lichess players`) and run `Start Cyborg Mode`.
  2. Inspect the generated candidate move cards.
- **Expected Behavior:** Fallback cards derived from Stockfish MultiPV without crowd data must clearly display `"Estimated (Stockfish fallback)"` instead of fabricated game counts, draw rates, and pick rates.
- **Actual Behavior:** Candidate cards display hardcoded simulated metrics (`14,000 games`, `2,200 games`, `1,400 games`, `Pick 79.5%` / `12.5%` / `8.0%`, `Draw 18.0%`, `Decisive 82%`) formatted identically to real Lichess database statistics with no per-card synthetic/estimated label.
- **Console / Network Errors:** Preceded by `HTTP 401` on `https://explorer.lichess.ovh/lichess?...`.
- **Likely File / Component Responsible:** `src/core/explorerFallback.ts` (`rankPriorVolume = [14000, 2200, 1400]`, lines 150–200) and `src/components/builder/AutoBuilderModal.tsx` (candidate card rendering).

---

### [FIXED] P1-8: Contradictory `Due` Card Counts Across Top Bar, Sidebar, and Progress Tab
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** Three definitions of "due", each computed at a different time.
- **Fix:** All three use `dueNodes` (new cards included, and the progress view says so) and one clock.
- **Regression Test:** `src/App.test.tsx`
- **Exact Repro Steps:**
  1. Drill 3 cards in `Study eiZ1Cmyl (White)` (`1. e4`, `2. d4`, and assisted `3. Bd3` -> short learning step `0.2d`), then re-import and hard-reload after ~1–2 minutes.
  2. Compare the `Due` numbers shown simultaneously in the Top Bar, Variation Tree Sidebar, and Progress Tab.
- **Expected Behavior:** All three surfaces use one consistent definition of `Due` (or label `New` vs `Review Due` clearly) and update consistently at the same timestamp.
- **Actual Behavior:** Simultaneously displayed contradictory counts on `Study eiZ1Cmyl (White)`:
  - Top bar badge: **`Due: 53`** (counts `New` + due non-New cards via `dueNodes`).
  - Variation Tree sidebar: **`New: 53 · Learning: 3 · Due: 1 · Lapsed: 0`** (excludes `State.New` from `Due`).
  - Progress tab: **`Due now: 53 of 56`** (statically omitted the 1 newly-matured learning card until later refresh, while counting 53 New cards as Due).
- **Console / Network Errors:** None.
- **Likely File / Component Responsible:**
  - `src/components/tree/treeUtils.ts` (`getFsrsStatus`, line 75: `card.state !== State.New`) vs `src/core/drillEngine.ts` (`dueNodes`, line 226) vs `src/core/progressStats.ts` (`computeProgress`, line 126).

---

### [FIXED] P1-9: Over-Aggressive `Model Game` Auto-Flagging Unchecks Valid Multi-Branch Pasted Theory PGNs
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** Player names alone were enough to call a chapter a model game.
- **Fix:** A chapter is a game if it has a result, or if it has players and no branches.
- **Regression Test:** `tests/core/studyImport/studyParser.test.ts` (the PGN above)
- **Exact Repro Steps:**
  1. Open `Import Study`, paste a theory PGN containing `[White "Tester"] [Black "Opponent"]`, `[Result "*"]`, and 4 nested RAV branches (`1. e4 e5 (1... c5 2. Nf3 (2. c3 d5 (2... Nf6 3. e5 Nd5)) 2... d6 3. d4) (1... e6 2. d4 d5) 2. Nf3 Nc6 3. Bb5 *`).
  2. Proceed to Step 2 (`Chapter Triage`).
- **Expected Behavior:** Short, heavily branched theory PGNs with `[Result "*"]` should default to `Theory` (checked), not `Model Game` (unchecked).
- **Actual Behavior:** Auto-flagged **`Model Game`** and left **UNCHECKED** (`0 / 1 chapters`, `+0 nodes`), disabling the Continue button unless the user manually spots and re-checks the chapter.
- **Console / Network Errors:** None.
- **Likely File / Component Responsible:** `src/core/studyImport/studyParser.ts` (lines 410, 426): `likelyModelGame: rootNodes.length > 0 && (hasPlayers || decided || longAndLinear)` flags *any* PGN with non-`?` `[White]` + `[Black]` tags as a model game regardless of branch count, length, or `*` result.

---

### [FIXED] P1-10: `Study Notation` View Flattens Nested RAV Variations Out of Order & Strips Inner Parentheses
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** Nested variations were flattened into one list, before the move they are alternatives to, without any marker.
- **Fix:** Moves are emitted in PGN order with bracket tokens; a shortened preview closes its brackets.
- **Regression Test:** `src/components/tree/VariationTree.test.tsx` (the line above)
- **Exact Repro Steps:**
  1. Import the nested-RAV PGN from P1-9 into `Messy Torture (White)`.
  2. Switch the Variation Tree sidebar from `Active Branch` to **`Study Notation`** and expand the `1... c5` sideline.
- **Expected Behavior:** Nested variations render with nested parentheses after the move they branch from: `(1... c5 2. Nf3 (2. c3 d5 (2... Nf6 3. e5 Nd5)) 2... d6 3. d4)`.
- **Actual Behavior:** Inner parentheses are stripped and sub-variations are emitted **before** their parent mainline continuation: `(1... c5 Sicilian 🐍 2. c3 Alapin ⚡ 2... Nf6 Nimzo-Alapin 🧠 3. e5 3... Nd5 2... d5 2. Nf3 2... d6 3. d4)`.
- **Console / Network Errors:** None.
- **Likely File / Component Responsible:** `src/components/tree/treeUtils.ts` (`flattenSideline`, lines 485–496): pushes alternate children recursively *before* `mainChild` into a flat array without nesting markers.

---

## P2 — Visual / UX / Mobile Friction

### [FIXED] P2-1: Widespread Mobile Touch Targets Smaller Than `44×44px` at `390×844`
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** Controls were sized for a mouse at every screen size.
- **Fix:** One base rule in `src/index.css` gives every control at least 44 x 44 px below 1024 px and on touch screens.
- **Regression Test:** `tests/e2e/qa-regressions.spec.ts` (measures every control in 10 views at 390x844)
- **Exact Repro Steps:**
  1. Resize viewport to `390×844` and inspect bounding boxes of interactive controls across all views and modals.
- **Expected Behavior:** Mobile interactive controls (buttons, tabs, close icons, toggles, move buttons, inputs) meet the `>= 44×44px` minimum touch target guideline.
- **Actual Behavior:** While the bottom 6-tab navigation bar and Drill `ActionBar` (`Hint`, `Why?`, `Sandbox`, `Flip`, `Next`) pass `>= 44px`, the vast majority of controls across the app fail:
  - **Global Header (every view):** `Select Repertoire` (`154×24px`), `Manage Repertoires` (`26×26px`), `Import Study` (`112×28px`), `Venom Builder` (`120×28px`), `Sync` (`69×28px`), `Backup & Settings` (`28×28px`).
  - **Drill Arena:** `Engine Lines (MultiPV 3)` (`171×24px`), `Drill Settings` (`30×22px`), `Mute sounds` (`26×26px`); inside `MoveDiffDrawer`: `Close` (`36×36px`), `Step line` (`73×19px`), `Overlay ON` (`90×24px`).
  - **Variation Tree (`38 / 44` controls fail):** `Active Branch` / `Study Notation` (`100–108×25px`), `Expand/Collapse All` (`67–73×25px`), `PGN Import / Export` (`153×24px`), `Drill All` (`76×24px`), breadcrumb pills (`38–71×20px`), transposition pills (`154×24px`).
  - **My Games & Leaks (`44 / 44` controls fail):** username inputs (`324×36px`), `White`/`Black` (`156×28px`), `Bullet`/`Blitz`/`Rapid` (`103×28px`), `Rescan Leaks` (`115×32px`), `Stream Full History` (`177×36px`), Date Range pills (`49–55×23px`), `Show Lichess API token` (`18×18px`), preview back/reset (`26×26px`), explorer move buttons (`29–36×24px` — fail both axes).
  - **Progress (`17 / 23` controls fail):** filter toggles (`97–100×24px`), `Show`/`Drill` row buttons (`53–59×25px`).
  - **Modals / Panels:** `Import Study` (`Close` `36×36px`, `Fetch Chapters` `320×32px`, `Cancel` `68×32px`, `+ New instead` `78×15px`); `Venom Builder` (`52 / 59` fail, incl. `Close` `36×36px`, stem `-`/`+` `24×24px`, stem pills `40–64×20px`, sticky `Start Cyborg Mode`/`Auto-Crawl` `175×32px`); `Manage Repertoires` (`7 / 7` fail, `Close` `24×24px`); `Backup & Settings` (`Close` `24×24px`, `Show token` `18×18px`, action buttons `24px` tall).
- **Console / Network Errors:** None.
- **Likely File / Component Responsible:** `src/App.tsx`, `src/components/drill/DrillArena.tsx`, `src/components/drill/MoveDiffDrawer.tsx`, `src/components/tree/VariationTree.tsx`, `src/components/personal/PersonalBookStudio.tsx`, `src/components/builder/AutoBuilderModal.tsx`, `src/components/studyImport/StudyImportModal.tsx`, `src/components/shared/RepertoireManager.tsx`, `src/components/shared/LichessTokenConfig.tsx`.

---

### [FIXED] P2-2: Desktop `PGN Import / Export` Panel Collides Horizontally Inside the `410px` Sidebar
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The columns followed the width of the window, not of the sidebar.
- **Fix:** Export and import are always stacked.
- **Regression Test:** `tests/e2e/qa-regressions.spec.ts`
- **Exact Repro Steps:**
  1. At `1440×900` on `Drill Arena`, click **`PGN Import / Export`** inside the right-hand `Variation Tree Explorer` sidebar (`410px` wide).
- **Expected Behavior:** Export and Import sections stack vertically cleanly inside the narrow sidebar (just as they do on mobile).
- **Actual Behavior:** Because the container uses viewport-based `lg:grid-cols-2` inside a `410px` `<aside>`, each column is squeezed to ~175px: the `Download` button collides with/overlaps the `IMPORT PGN` heading, `Import Repertoire Name` truncates (`"Smith-Morra Gar..."`), and `Merge PGN` / `Import PGN` stack awkwardly.
- **Console / Network Errors:** None.
- **Likely File / Component Responsible:** `src/components/tree/VariationTree.tsx` (line 1119: `lg:grid-cols-2` inside the `xl:w-[410px]` sidebar from `src/App.tsx` line 1048).

---

### [FIXED] P2-3: Study Import Step 4 (`Confirm`) Skipped & Open Modal Resets to Step 1 on New Repertoire Import
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The dialog was keyed by the active repertoire, so it started over as soon as the new one became active.
- **Fix:** The key is gone, the summary stays, and the button says "Create White/Black Repertoire".
- **Regression Test:** `src/components/studyImport/StudyImportModal.test.tsx`
- **Exact Repro Steps:**
  1. Open `Import Study`, select `+ Create New Repertoire...`, fetch `eiZ1Cmyl` (or `j43moXo6`), and click `Merge into Repertoire (+116 nodes)` (0 conflicts).
- **Expected Behavior:** The wizard advances to Step 4 (`Confirm`) showing the import summary (`New Cards Queued`, `Drill New Lines`, `Explore Tree`), and the button says `Create Repertoire` rather than `Merge into Repertoire`.
- **Actual Behavior:** Clicking `Merge into Repertoire` immediately resets the open modal back to Step 1 (`Source & Presets`), completely skipping Step 4 (`Confirm`).
- **Console / Network Errors:** None.
- **Likely File / Component Responsible:** `src/components/studyImport/StudyImportModal.tsx` (lines 189–192, 402, 439): `runFinalMerge()` calls `setStep(4)` and immediately invokes `onImportComplete(result, 'close')`, which changes `activeRepertoire.id` in `App.tsx` (line 371); because `StudyImportModal` renders `<StudyImportDialog key={props.activeRepertoire.id} />`, React remounts the dialog and wipes `step = 4` back to `step = 1`.

---

### [FIXED] P2-4: `Variation Tree & PGN` Toolbar Button Is a Desktop No-Op & Silently Flips Mobile Tab to `Tree`
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The button only opened a sidebar that was already open, and switched the phone tab.
- **Fix:** It opens and closes the tree with its PGN panel, has a pressed state, and leaves the phone tab alone.
- **Regression Test:** `src/App.test.tsx`
- **Exact Repro Steps:**
  1. At `1440×900` on `Drill Arena` (where the tree sidebar is open by default), click **`Variation Tree & PGN`** in the top toolbar.
  2. Resize viewport to `390×844`.
- **Expected Behavior:** Clicking `Variation Tree & PGN` either toggles/focuses the tree/PGN panel or has clear active state, and resizing to mobile does not unexpectedly switch the user off `Drill`.
- **Actual Behavior:** Clicking `Variation Tree & PGN` while on `Drill Arena` with the sidebar expanded performs **zero visible action** (no toggle, doesn't open `PGN Import / Export`, no `aria-pressed`), yet silently calls `setMobileTab('tree')`, causing a subsequent resize to `390×844` to land on `Tree` instead of `Drill`.
- **Console / Network Errors:** None.
- **Likely File / Component Responsible:** `src/App.tsx` (`openTreeAndPgn`, lines 574–578; button lines 737–746).

---

### [FIXED] P2-5: `Personal OpeningTree Explorer` Column Header Stuck on `SF + Personal` After Switching to `Masters`
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The header followed a flag that a successful answer did not clear.
- **Fix:** The header follows the answer that is shown.
- **Regression Test:** `src/components/personal/harvestProgress.test.tsx`
- **Exact Repro Steps:**
  1. Open `My Games & Leaks` with no Lichess API token (triggers `HTTP 401` on `Lichess 2000+`, setting column header to `SF + Personal`).
  2. Click **`Masters`** in the `Compare with` radio group (`GET https://explorer.lichess.ovh/masters` returns `HTTP 200`).
- **Expected Behavior:** The 4th column header updates to **`Masters`** to match the real Masters game counts displayed (`627,286 games`, `332,635 games`).
- **Actual Behavior:** The table displays real Masters numbers, but the column header remains stuck on **`SF + PERSONAL`** because `explorerAuthFallback` is never cleared on a successful `HTTP 200` Explorer response.
- **Console / Network Errors:** None.
- **Likely File / Component Responsible:** `src/components/personal/PersonalBookStudio.tsx` (lines 554–597, 1608–1610): `setExplorerAuthFallback(false)` is missing in the `.then((res) => ...)` success path.

---

### [FIXED] P2-6: Mobile `MoveDiffDrawer` Visibility Anomaly & Inline Panels Ignore `Escape` / Render Off-Screen
- **Status:** `[FIXED]` in `644f45d`
- **Root Cause:** The drawer was always mounted and slid in, so it was off screen at first. The two panels had no keyboard handling and opened at the top of the page.
- **Fix:** The drawer exists only while open and appears at once. Both panels close on `Escape` and scroll into view (`src/hooks/useInlinePanel.ts`).
- **Regression Test:** `src/App.test.tsx`, `src/components/drill/DrillArena.flow.test.tsx`, `tests/e2e/qa-regressions.spec.ts`
- **Exact Repro Steps:**
  1. At `390×844` in `Drill Arena`, play a wrong move in `Messy Torture` and tap `Why?` (`MoveDiffDrawer`).
  2. On Desktop (`1440×900`) and Mobile (`390×844`), open `Manage Repertoires` or `Backup and Server Settings` (and on Mobile, open them while scrolled down in `Tree` or `My Games & Leaks`), then press `Escape`.
- **Expected Behavior:** `Why?` opens a clearly visible bottom sheet on mobile; `Manage Repertoires` and `Backup and Server Settings` close on `Escape` and remain visible in viewport when opened while scrolled down.
- **Actual Behavior:**
  - On mobile `390×844`, tapping `Why?` drew the red/green arrows and 4-ply square highlights and mounted `[data-testid="move-diff-drawer"]` (`x: 0, y: 209.6, 380×506.4px`, `isVisible() === true`), yet the drawer surface did not visually paint over the viewport in the capture immediately after `visible`.
  - `Manage Repertoires` and `Backup and Server Settings` are inline `<section>` blocks rendered above `<main>`, NOT modals: pressing `Escape` does **NOT** close them, and opening them while scrolled down on mobile renders them off-screen at `y: 79` with no scroll-into-view.
  - Also, a hidden empty `[role="dialog"]` (`MoveDiffDrawer` with `aria-hidden="true"`) always remains mounted in the DOM even when closed.
- **Console / Network Errors:** None.
- **Likely File / Component Responsible:** `src/App.tsx` (lines 585–587, 863–991), `src/components/drill/MoveDiffDrawer.tsx` (lines 71–86), `src/components/shared/RepertoireManager.tsx`.

---

### [FIXED, except 7] P2-7: Additional Navigation, Keyboard, & Polish Defects
Fixed in `644f45d`; regression tests in `tests/e2e/qa-regressions.spec.ts` (1, 3, 4; added in `d65cfcd`), `src/components/drill/DrillArena.flow.test.tsx` (2, 5, 6).

1. **Repertoire `<select>` opens on `ArrowLeft`/`ArrowRight` while focused:** After switching repertoires, `<select data-testid="repertoire-selector">` retains focus; pressing `ArrowLeft`/`ArrowRight` opens/mutates the native select dropdown instead of stepping board moves (`src/App.tsx:603–615`, `src/components/drill/DrillArena.tsx:122–127`).
   - `[FIXED]` The select kept the focus after a choice. It now gives it up.
2. **Clicking a deep tree node cannot step backward via `ArrowLeft`:** Clicking e.g. `10. Be3` in `VariationTree` initializes Sandbox with `moves: []` at `10. Be3`, so `ArrowLeft` is dead (`sandbox.moves.length === 0`) and cannot step back along the repertoire tree (`src/components/drill/DrillArena.tsx:104–107, 294–299, 801–803`).
   - `[FIXED]` The sandbox started at the clicked position without the moves leading to it. It now gets the whole line, so the arrow keys step through it.
3. **Duplicate `Venom Builder` and `Sync` buttons on mobile (`390×844`):** Both appear in the top header's 2nd row AND in the bottom navigation tab bar, consuming vertical space while `Select Repertoire` truncates (`"Smith-Morra Gambit (Whi..."`) (`src/App.tsx:727–771, 1085–1160`).
   - `[FIXED]` The header showed its desktop buttons at every size. Below 1024 px they are only in the bottom bar.
4. **Truncated `Locked Trunk` badge in mobile `Venom Builder`:** At `390×844`, the purple badge clips (`"Locked Trunk: 1.e4 c5 2.d4 cxd4 3.c3 dxc3 4..."`) (`src/components/builder/AutoBuilderModal.tsx`).
   - `[FIXED]` The badge cut its text to one line. It now wraps.
5. **Stockfish search depth omitted from Analysis panel:** `Stockfish Multi-PV` shows score and PV lines, but never displays search depth (`src/components/drill/DrillArena.tsx:1402–1550`, `src/core/stockfishDiffEngine.ts:50–60`).
   - `[FIXED]` The depth was read from the engine but not passed on. The panel shows it.
6. **Brief `"Your move"` status flash during opponent lead-in animation:** Advancing to card `2/7` shows `"Your move"` while the board still renders the pre-lead-in FEN for `450ms` before the opponent's move animates (`src/components/drill/DrillArena.tsx:188–205, 355–366`).
   - `[FIXED]` The status ignored the lead-in. It says "Opponent to move…" until the move was played.
7. **Intermittent first-run reload during Chess.com harvest:** On the very first `MagnusCarlsen` harvest (`Last 6m`), after fetching 3 archive months (`2026/12`–`2026/10`), the page unexpectedly navigated/reloaded back to `Drill Arena` with `0` games saved (could not be reproduced on the 2nd attempt, which completed all 68 months cleanly; flagged for investigation around Service Worker / Vite HMR or unhandled worker restart).
   - `[NOT REPRODUCED]` No code in the app reloads the page: `src/pwa.ts` and the workers have no such path. The likely cause, not proven, is the Vite dev server: source files were being edited in this folder during the QA run, and Vite reloads the page when it cannot hot-swap a module. The production build has no such mechanism. What was lost is covered: since `187b37b` a download that fails part-way keeps the months it already has.
