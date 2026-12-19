# VenomRep Overnight UI/UX & Browser Verification Report

Branch: `feat/overnight-ui`  
Verification Baseline: `npm run typecheck`, `npm run lint`, `npm test` (20 test files / 216 tests passing), live Browser Agent audit at Desktop (`1440×900`) and Mobile (`390×844`).

---

## Initial UI Audit (Phase 0)

### 1. Frontend Architecture Inventory
- **Entry & Shell:** `src/App.tsx` (1,073 lines) renders sticky top header, optional inline drawers (`RepertoireManager`, Backup/Sync/Lichess Token panel), split-pane main workspace (`DrillArena` + collapsible `VariationTree` sidebar, or `PersonalBookStudio`, or `ProgressView`), lazy-loaded `AutoBuilderModal`, and a 6-tab fixed mobile bottom navigation bar.
- **Board Layer:** `src/components/board/ChessgroundBoard.tsx` wraps `chessground` (`9.2.1`) with `chessground.base.css`, `chessground.brown.css`, `chessground.cburnett.css`, drag-and-drop + tap-to-move, SVG `autoShapes`, and percentage-positioned square highlight overlays (`shapes.ts`). Currently hardcodes `showDests: true`, meaning legal-move destination dots are always shown during active recall drills.
- **Core Contracts & Study Import Status:** `src/types/contracts.ts` and `src/core/studyImport/` do not exist yet on `feat/overnight-ui` (being built concurrently on `feat/overnight-core`). Existing PGN parsing lives in `src/core/pgnCompiler.ts` and existing tree import/export lives inside `VariationTree.tsx`.
- **Styling:** Tailwind CSS v4 (`@import "tailwindcss";` in `src/index.css`) with dark `neutral-950` / `neutral-900` surfaces, violet/emerald/amber accents, and minimal custom CSS (only Chessground coordinate tweaks). No custom dark scrollbar styling yet.

### 2. Console Errors, Warnings & Network Audit
- **Uncaught Console / Page Errors:** `0`
- **React Warnings:** `0`
- **Network Notes:**
  - `https://explorer.lichess.ovh/lichess?...` returns `HTTP 401` when no Lichess Personal Access Token (`lip_...`) is configured (expected under Lichess March 2026 Explorer auth policy). The UI surfaces an amber fallback banner (`Stockfish MultiPV 3 + Personal Book fallback active`) and synthesizes fallback rows.
  - `/stockfish/stockfish-19-lite.js` loads cleanly (`HTTP 200`/`304`).

### 3. Desktop (`1440×900`) Audit Findings
- **Drill Arena + Variation Tree Sidebar:**
  - Header: `53px` height, single row, zero horizontal overflow (`scrollWidth === innerWidth`).
  - Board: `520×520px` crisp square. Clicking `e2` displayed legal-move destination dots (`e3`, `e4`) — violates Zero-Hint Drill Mode default requirement (to be fixed in Phase 2).
  - Sidebar (`VariationTree`): `410×553px` leaves ~246px unused viewport height below it while forcing an internal bright OS-default scrollbar.
  - Study Notation mode truncates longer comments and wraps `Transposition ×2` + FSRS badges onto multiple lines on narrow cells.
  - At intermediate desktop widths (~1120px), the header wraps to 2 rows (`89px`) and DrillArena header controls wrap.
- **Venom Builder (`AutoBuilderModal`):**
  - Cleanly sized (`768×828px`) with all 3 Search Anchor Modes (`Lock Opening Stem`, `Current Board Position`, `Fill Repertoire Gaps`) toggling properly.
  - Raw `Anchor: <FEN>` sits inline next to the heading, `Starting FEN` clips visually, and opening the modal leaves the background page scrollable (double scrollbar on smaller heights).
- **My Games & Leaks (`PersonalBookStudio`):**
  - 3-column desktop grid fits cleanly with no horizontal overflow.
  - Filter pills in the Leaks Queue wrap unevenly `3 + 1`, and pending Explorer loading text truncates (`Lichess 2000–2200...`).
  - Missing Date Range (`Last 3m`/`6m`/`1y`/`2y`/`All time`), Min Rating, and Min Games filters (to be added in Phase 3).
- **Progress View:**
  - Clean 4-card KPI grid and forecast bar chart, but the Today bar cap label (`40`) overlaps the top gridline.
- **Settings & Repertoire Drawers:**
  - Inline drawers push the workspace down cleanly, though destructive `Reset Seed Repertoires` sits right next to export buttons, and native light scrollbars clash with the dark theme.

### 4. Mobile (`390×844`) Audit Findings
- **Drill Arena:**
  - Sticky header grows to `125px` (3 stacked rows) and duplicates `Venom Builder` + `Sync` buttons already present in the bottom mobile navigation bar (`56px`).
  - Board renders at `351×351px`. `ActionBar` (`73px` at `y=715..788`) sits flush above the bottom tab bar (`56px` at `y=788..844`) with `0px` overlap, though unnecessary vertical scrolling (`main` `972px`) occurs because of `min-h-screen pb-36`.
- **Variation Tree Tab:** `351×607px`, zero horizontal overflow, clean wrapping.
- **My Games & Leaks Tab:** Zero page-level overflow, but the internal `Personal OpeningTree Explorer` table (`366px` inside `323px` card) triggers a bright horizontal scrollbar and pushes the `Venom` column off-screen; W/D/L percentages wrap awkwardly.
- **Progress Tab:** Switching from a scrolled tab (Leaks) to Progress does **not** reset window scroll (`y = -156`), leaving the heading and top KPI cards hidden behind the sticky `125px` header. X-axis labels truncate to `"To..."` and `"26..."`.
- **Venom Builder Modal:** Zero horizontal overflow (`375×776px`), but the mobile API Token icon button lacks an `aria-label` when its text hides on small screens, footer buttons stack left-aligned across 3 rows, and double vertical scrollbars appear.

### 5. Action Plan for Phases 1–4
1. **Phase 1:** Add `src/types/contracts.ts` (matching `CONTRACTS.md` Section 3), build `src/hooks/useStudyImporter.ts` (cleanly tagged `// @MERGE_SWAP_TO_CORE` with real Lichess study fetch + multi-chapter PGN parser/pruner/conflict detector + Dexie merge), and build the 4-step `src/components/studyImport/` wizard with all 9 Quick Presets, Chapter Triage, Visual Mini-Board Conflict Resolver, and post-import confirmation toast + "Start Drilling New Lines". Wire cleanly into `App.tsx` header & mobile bar while tightening mobile header height and dark scrollbars.
2. **Phase 2:** Upgrade `ChessgroundBoard`, `DrillArena`, and `src/index.css` for Zero-Hint Drill Mode (default ON, persisted in `localStorage`), subtle red flash + origin-only pulse on 1st wrong attempt, green arrow + study comment + `[%cal]`/`[%csl]` + NAG badges + physical board replay on 2nd wrong attempt, crisp Weak Queue header pill, `< 2.5s Easy` response timer pill, and instant keyboard navigation (`Left`/`Right`/`Up`/`Down`, `Space`, `R`, `H`, `W`, `S`, `F`).
3. **Phase 3:** Enhance 4-Ply Visual Diff toggleable square-diff overlay + MultiPV quick-preview & rapid-navigation abort/cancel feedback; polish Venom Builder locked tabiya badge, sharpness weight, and candidate cards with smoothed win% + raw game count + decisiveness + MultiPV spread + 1-click "Add to Repertoire"; enhance Lichess Auth Status Bar + 429 cooldown countdown banner + Personal Harvester Date Range / Min Rating / Min Games filters.
4. **Phase 4:** Run full Playwright E2E + Browser Agent stress test across Desktop (`1440×900`) and Mobile (`390×844`), polish any responsive regressions (scroll-to-top on tab switch, mobile table layout, Progress chart label spacing, modal body scroll lock), and finalize this report.

---

## Phase 1: Lichess Study Import Wizard + Chapter Triage + Conflict Resolver

### Implemented
- **Shared Contracts (`src/types/contracts.ts`):** Added local contract copy verbatim matching `CONTRACTS.md` Section 3 (`Side`, `BoardAnnotation`, `ParsedMoveNode`, `ParsedStudyChapter`, `ParsedStudy`, `StudyImportOptions`, `RepertoireConflict`, `StudyMergePreview`, `PresetLichessStudy`).
- **Adapter & Hook (`src/hooks/useStudyImporter.ts`, tagged `// @MERGE_SWAP_TO_CORE`):**
  - Seeds all 9 curated Lichess presets (`CONTRACTS.md` Section 5).
  - Single-concurrency study PGN fetcher with 15-minute TTL cache, FastAPI `/api/lichess/study/{id}` proxy attempt + direct Lichess fallback, and 60s HTTP 429 cooldown tracker.
  - Multi-chapter PGN study parser handling RAVs, NAGs, `[%cal]`/`[%csl]` annotations, orientation, custom FENs, and `likelyModelGame` / `likelyIntroOnly` heuristics.
  - Anti-bloat depth & frequency pruner, transposition counter, conflict detector, and FSRS-preserving DAG merger with orphan-branch pruning.
- **4-Step Study Import Wizard (`src/components/studyImport/`):**
  - `StudySourceStep`: URL/ID input with live ID extraction, raw PGN paste + `.pgn` file dropzone, Target Repertoire selector (merge into existing or Create New with side toggle), and 9 Quick Presets grouped by White (6) and Black (3).
  - `ChapterTriageStep`: Smart auto-uncheck defaults for `Model Game`, `Intro Only`, and `Custom FEN`, 1-click toolbar (`Select All Theory`, `Uncheck Model Games`, `Invert`), Max Depth slider + Unlimited toggle, Include Custom-FEN toggle, optional Frequency Prune toggle, and live summary pills.
  - `ConflictResolverStep`: Compact interactive `ChessgroundBoard` mini-board at the exact conflicting FEN with blue (Existing) vs amber (Incoming) arrows, side-by-side commentary & personal/explorer stats, per-conflict `Keep Mine` / `Use Study` / `Keep Both`, bulk actions, and `1`/`2`/`3` + `←`/`→` + `Enter` keyboard shortcuts.
  - `ImportSummaryStep` & Post-Import Toast in `App.tsx`: Full breakdown metrics + 1-click **Start Drilling New Lines** button.
- **Audit Fixes Landed:** Dark scrollbar styling in `src/index.css`, mobile header height reduced from `125px` → `78px`, scroll-to-top on view/tab change, and `ChessgroundBoard` zero-width `ResizeObserver` guard eliminating mobile SVG `NaN` `<line>` warnings.

### Verification
- `npm run typecheck`: PASS (`0` errors)
- `npm run lint`: PASS (`0` warnings, `0` errors)
- `npm test`: PASS (`21` files / `218` tests, including new `StudyImportModal.test.tsx`)
- `npm run build`: PASS (`studyImport` code-split into `17.7 kB` gzip chunk)
- **Live Browser Agent (`1440×900` & `390×844`):** Verified all 4 steps end-to-end, live triage pruner updates, mini-board conflict arrows, keyboard/click resolution, post-import drill launch + toast, zero horizontal overflow on mobile (`390px`), and zero React warnings.

---

## Phase 2: Blitz-Authentic Drill Mode & Study Annotation Rendering

### Implemented
- **Zero-Hint Drill Mode Default (`ChessgroundBoard.tsx`, `DrillArena.tsx`, `src/index.css`):**
  - Strips all Chessground legal-move destination dots (`showDests: false`, `data-zero-hint="true"`) and hover guides during active recall drills (`awaiting` & `hint`) by default.
  - Added compact Drill Settings popover (`data-testid="drill-settings-btn"`) with persisted `Show Legal Move Hints` toggle (`localStorage` key `venomrep:showLegalMoveHints`, default `false`).
  - Added subtle `Zero-Hint` status indicator and reduced Chessground animation duration to `140ms` for blitz responsiveness.
- **Second-Chance & `sessionWeakQueue` Visual Feedback:**
  - Added subtle `380ms` red board border/tint flash (`venom-wrong-flash`) on 1st and 2nd wrong attempts.
  - 1st wrong attempt: origin-only pulsing square highlight + compact amber badge (`Second Chance — Move this piece`) with zero destination/comment leakage.
  - 2nd wrong attempt: reveals green solution arrow, imported study comments + NAG badges + `[%cal]`/`[%csl]` arrows/squares, and prompts physical board replay (`Play the correct move on the board to continue`).
  - Added crisp Weak Queue header pill (`data-testid="weak-queue-pill"`) displaying remaining items and required cold pass count (`1 cold pass left` / `2 consecutive passes left`).
- **Imported Lichess Annotations & NAGs (`src/components/drill/annotationUtils.ts`):**
  - Renders color-coded `[%cal]` arrows and `[%csl]` circles (`G`/`R`/`B`/`Y`) + formatted study comments + semantic NAG badges (`!`, `!!`, `?!`, `?`, `±`, `∞`, `⩲`, `↑`, `→`, `⇆`, etc.) in both Sandbox/Explorer mode and Drill Reveal/Review — strictly suppressed before answering.
  - Bounded commentary card (`max-h-36 overflow-y-auto`) prevents board height overflow and eliminates layout shift (`min-h-[96px]`).
- **Keyboard & Speed Ergonomics:**
  - Added subtle response timer badge (`< 2.5s · Easy` threshold feedback) after correct solves.
  - Expanded keyboard navigation: `Left`/`Right`/`Up`/`Down` stepping + redo in Sandbox, `Right`/`Space` next when resolved, `Space`/`F` flip, `R` reset, `H` hint, `W` why, `S` sandbox, `Esc` close.
  - Wrapped `ChessgroundBoard` `ResizeObserver` redraw in `requestAnimationFrame` to eliminate Chromium ResizeObserver loop notifications.

### Verification
- `npm run typecheck`, `npm run lint`, `npm test` (`21` files / `220` tests), `npm run build`: PASS (`0` errors, `0` warnings).
- **Live Browser Agent (`1440×900` & `390×844`):** Verified Zero-Hint default (`moveDestTotal=0` on `e2`), Drill Settings toggle ON/OFF, cold 1st-try pass + response timer badge, 1st-fail origin-only pulse on `d2` with zero comment leak, 2nd-fail green solution arrow + physical board replay + Weak Queue header pill (`Weak Queue: 1 (2 consecutive passes left)`), Sandbox `[%cal]`/`[%csl]` arrows/circles + NAG `!` badge on `3. c3` and `7. Bxf7+!`, zero SVG `NaN` errors, and zero mobile horizontal overflow.

---

## Phase 3: Stockfish 4-Ply Visual Diff, Venom Builder UX & Personal Harvester Progress

### Implemented
- **Stockfish 4-Ply Visual Diff & MultiPV Panel (`MoveDiffDrawer.tsx`, `DrillArena.tsx`):**
  - Added toggleable **4-Ply Square-Diff Overlay** button (`data-testid="toggle-square-diff-overlay"`) inside `MoveDiffDrawer` with per-category square counts and 1-click **Step line** buttons to walk through either the 4-ply refutation PV or book PV on the Sandbox board.
  - Stabilized `StockfishAnalysisPanel` height (`min-h-[116px]`), added inline `Updating…` pill, micro-debounced rapid interrupts (`80ms`) with explicit `AbortError` suppression for zero flicker during fast arrow-key navigation, and labeled the return CTA **Return to Position**.
- **Venom Auto-Builder Control Panel (`AutoBuilderModal.tsx`):**
  - Added prominent **Locked Trunk / Opening Tabiya badge** (`data-testid="locked-trunk-badge"`, e.g. `Locked Trunk: 1.e4 c5 2.d4 cxd4 3.c3 dxc3 4.Nxc3`).
  - Added **Sharpness Weight** slider (`0.5×–2.0×`, `data-testid="sharpness-weight-slider"`, tagged `// @MERGE_SWAP_TO_CORE`) that actively re-ranks Cyborg candidates.
  - Upgraded Cyborg candidate cards with Bayesian **Smoothed Win%** (`k=300` prior) alongside raw game counts, **Decisiveness (`1 - drawRate`)**, MultiPV Spread / Cliff, Stockfish Eval, and 1-click **Add to Repertoire** (`data-testid="add-candidate-to-rep-<uci>"`).
  - Landed Phase 0 audit fixes: body scroll lock while modal is open, accessible `aria-label` on mobile API Token icon button, and clean responsive 2-column mobile footer grid.
- **Personal Game Harvester, Lichess Auth Status Bar & Progress Chart (`LichessTokenConfig.tsx`, `PersonalBookStudio.tsx`, `ProgressView.tsx`, `App.tsx`):**
  - Added live **Lichess Auth Status Pill** (`Authenticated` / `Missing Token — Explorer 401 Risk` / `Token Rejected (401)`), Settings button auth status dot, and live **HTTP 429 Cooldown Countdown Banner** subscribed to `LICHESS_RATE_LIMIT_EVENT`.
  - Added **Date Range** (`Last 3m` / `Last 6m` / `Last 1y` / `Last 2y` / `All time`), **Min Rating**, and **Min Games** filters in `PersonalBookStudio` (tagged `// @MERGE_SWAP_TO_CORE`), plus sealed cached months & NDJSON incremental sync badges.
  - Tightened mobile `PersonalBookStudio` Explorer table columns (eliminated horizontal card overflow at `390px`), added `ProgressView` chart headroom so the Today cap label clears the top gridline, and replaced truncating x-axis ticks with clean non-truncating dates.

### Verification
- `npm run typecheck`, `npm run lint`, `npm test` (`21` files / `222` tests), `npm run build`: PASS (`0` errors, `0` warnings).
- **Live Browser Agent (`1440×900` & `390×844`):** **Zero console errors, zero React warnings, and zero ResizeObserver warnings** across 64 steps. Verified MoveDiffDrawer 4-ply arrows + toggleable square-diff highlights, MultiPV 3 preview + Return to Position, Venom Builder Locked Trunk + Sharpness Weight + Cyborg cards, Lichess Auth Status pill state flip, Personal Harvester filter bar, and clean mobile `390px` layouts across Progress, Leaks, and Builder.

---

## Phase 4: Full Browser Agent E2E Stress Test & Responsive Polish

### Implemented
- **New Playwright E2E Suite (`tests/e2e/overnight-ui.spec.ts`):** End-to-end automated coverage across Desktop (`1440×900`) and Mobile (`mobile-s22-ultra`) for:
  1. Lichess Study Import Wizard (all 9 Quick Presets, multi-chapter PGN triage, auto-uncheck of Intro/Model Game/Custom FEN, visual mini-board Conflict Resolver, keyboard `3` Keep Both, Start Drilling New Lines + toast).
  2. Blitz Zero-Hint Drill Mode (default OFF legal-move dots, Drill Settings toggle, 1st-fail origin-only pulse + Second Chance badge, 4-Ply Visual Diff overlay toggle, 2nd-fail green solution arrow + physical board replay + Weak Queue header pill).
  3. Venom Builder Locked Trunk + Sharpness Weight, Settings Lichess Auth Status pill state transitions, PersonalBookStudio filter controls, and zero horizontal overflow assertion.
- **Chessground 9 Reliability Fix (`src/components/board/ChessgroundBoard.tsx`):**
  - Discovered via Playwright E2E that toggling Chessground's `viewOnly: true -> false` across a `ResizeObserver` `redrawAll()` during an opponent lead-in animation permanently unbound board DOM pointer listeners for Black repertoires.
  - Fixed by keeping `viewOnly: false` while enforcing non-interactive state cleanly via `movable.color`, `movable.dests`, `draggable.enabled`, and `selectable.enabled`, and limiting `ResizeObserver` redraws to real size/visibility transitions inside `requestAnimationFrame`.
- **Legacy E2E Helper Updates (`tests/e2e/coverage.spec.ts`, `tests/e2e/venomrep.spec.ts`):** Updated board click helpers to wait for piece selection (`square.selected`) instead of legal-move dots (`square.move-dest`) so existing suites pass seamlessly under Zero-Hint Drill Mode default.

### Verification Summary
- **`npm run typecheck`:** PASS (`0` errors)
- **`npm run lint`:** PASS (`0` warnings, `0` errors)
- **`npm test` (Vitest):** PASS (`21` test files / `222` tests passing)
- **`npm run test:e2e` (Playwright):** PASS (`27` passed, `0` failed across `desktop-chromium` + `mobile-s22-ultra`, `7` desktop-only skipped by design)
- **`npm run build`:** PASS (`0` errors)
- **Live Browser Agent E2E Stress Test (`1440×900` & `390×844`):**
  - Console errors: `0` | Page errors: `0` | React warnings: `0` | ResizeObserver warnings: `0`
  - Verified full journey: Study Import → Triage → Visual Conflict Resolver → Start Drilling New Lines → Zero-Hint Check → 1st-Fail Hint + 4-Ply Visual Diff Toggle → 2nd-Fail Reveal + Physical Replay + Weak Queue Pill → Sandbox Rapid `←`/`→`/`R` MultiPV Stress Test → Leaks Filters → Progress Chart → Venom Builder → Settings.
  - Verified **zero horizontal overflow** (`overflows = []`) across all 6 mobile views (`Drill`, `Tree`, `Leaks`, `Progress`, `Import Study Modal`, `Venom Builder Modal`) at `390×844` and clean scroll-to-top reset when switching tabs.

---

## Morning Merge Checklist (`feat/overnight-ui` + `feat/overnight-core`)

Every temporary client-side adapter is tagged with `// @MERGE_SWAP_TO_CORE`:
1. **`src/types/contracts.ts`:** Accept `feat/overnight-core`'s canonical version (matches Section 3 verbatim).
2. **`src/hooks/useStudyImporter.ts`:** Swap `fetchStudyPgn`, `parseStudyPgn`, `computeStudyMergePreview`, and `applyStudyMerge` to call `src/core/studyImport/` and FastAPI `/api/lichess/study/{study_id}` directly.
3. **`src/components/builder/AutoBuilderModal.tsx`:** Forward `sharpnessWeight` into core `VenomConfig` once merged.
4. **`src/components/personal/PersonalBookStudio.tsx`:** Forward `dateRange`, `minRating`, and `minGames` directly into core Personal Book harvester/query filter APIs once merged.
5. **Ownership Guarantee:** Zero edits were made to `backend/**`, `src/core/**`, `src/db/**`, `src/workers/**`, `src/seeds/**`, `tests/core/**`, or `tests/fixtures/**`.




