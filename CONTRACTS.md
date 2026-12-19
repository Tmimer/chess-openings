# Overnight Development Contract — Chess Opening Repertoire Trainer

Both agents MUST follow this contract verbatim. Do not rename exported types, API routes, or storage keys defined here.

## 1. Strict File Ownership (Zero Merge-Conflict Boundary)
Inspect the existing repo structure first. Adapt paths if folders differ, but NEVER edit files owned by the other agent:

- **Claude Code (`feat/overnight-core`) owns:**
  - `backend/**` (FastAPI routes, Lichess proxy, rate limiter, sync endpoints, Python tests)
  - `src/types/contracts.ts` (canonical shared TypeScript interfaces)
  - `src/core/**`, `src/db/**`, `src/workers/**`, `src/seeds/**`, `src/engine/**`, `src/services/**`, `src/lib/**`, `src/store/**` (DAG, FEN normalizer, PGN/Study parser, Pruner, FSRS, Venom Builder, Personal Game Harvester, Stockfish worker protocol, IndexedDB layer)
  - `tests/core/**`, `tests/fixtures/**`, `src/core/**/*.test.ts`, `src/db/**/*.test.ts`, `src/seeds/**/*.test.ts` (core unit & integration tests + cached PGN fixtures — do NOT edit `tests/e2e/**` or `src/components/**/*.test.tsx`)

- **Antigravity (`feat/overnight-ui`) owns:**
  - `src/App.tsx`, `src/components/**`, `src/pages/**`, `src/views/**`, `src/hooks/**`, `src/styles/**`, `src/**/*.css`
  - `tests/e2e/**`, `e2e/**`, `src/components/**/*.test.tsx` (Playwright/Browser Agent verification scripts & UI component tests)
  - **Note on `src/types/contracts.ts`:** If `src/types/contracts.ts` does not exist yet in `feat/overnight-ui`, Antigravity may create a temporary copy matching Section 3 below so `tsc` passes; during morning merge, `feat/overnight-core`'s version is canonical.

## 2. Non-Negotiable Domain Invariants
1. **4-Field Normalized FEN Key:** Key all DAG nodes by `piecePlacement activeColor castling legalEnPassant`. Strip halfmove and fullmove clocks. **CRITICAL:** Only preserve the en-passant square if a legal en-passant capture actually exists in that position; otherwise set en-passant to `-`.
2. **Lichess Auth & Rate Limiting:**
   - All `https://explorer.lichess.ovh/*` requests MUST include `Authorization: Bearer <token>` (from synced settings/localStorage or proxied via FastAPI `LICHESS_API_TOKEN`).
   - Enforce a strict single-concurrency request queue for all Lichess APIs (`explorer.lichess.ovh` and `lichess.org/api/study/*`) with a mandatory 60-second cooldown on HTTP 429.
3. **Personal Game Harvester:**
   - Chess.com PubAPI monthly archives MUST be fetched strictly sequentially newest-to-oldest (NEVER `Promise.all`). Completed past months (`YYYY/MM` < current month) MUST be sealed in IndexedDB and never re-fetched; only re-fetch the current month.
   - Lichess games MUST stream via `Accept: application/x-ndjson` + `ReadableStream` line-by-line with incremental `since={lastFetchedTimestamp}`.
   - Aggregate up to ply 30 into `PersonalBookDAG`.
4. **Venom Auto-Builder:**
   - NEVER overwrite root moves or the opening-defining trunk (Tabiya stem-locking). Always anchor to (a) Current Board Position, (b) Auto-Detected Opening Tabiya, or (c) Uncovered Opponent Branches/Leaves.
   - NEVER score moves on raw `wins / totalGames` with small samples. Enforce hard `minCandidateGames` floor (default 500, configurable 500–2000+) and use Bayesian prior smoothing `(wins + k * 0.5) / (games + k)` (`k >= 300`) or 95% Wilson CI Lower Bound.
   - Score sharpness via decisiveness (`1 - drawRate`), asymmetric tension, and Stockfish MultiPV spread (`|PV[1] - PV[2]|`), bounded by `evalDropCp <= maxEvalDropCp`.
5. **FSRS Second-Chance Grading (`ts-fsrs`):**
   - 1st attempt correct -> `Good` (3), or `Easy` (4) if responseTimeMs < 2500 and card stability > 3 days.
   - 1st attempt wrong -> show origin-square hint -> 2nd attempt correct -> flag `AssistedRecall`, grade `Again` (1) in FSRS, inject into `sessionWeakQueue` requiring 1 cold 1st-try pass before session ends.
   - 2nd attempt wrong -> reveal solution arrow + comment -> require physical board replay -> grade `Again` (1) -> require 2 consecutive cold passes in `sessionWeakQueue`.
6. **Zero-Hint Drill Mode Default:** During active recall drills, disable legal-move dots and square highlights by default (expose an explicit toggle in settings, default `false`).
7. **Stockfish 4-Ply Visual Diff:** Run 4-ply MultiPV in Stockfish Web Worker on mistake/analysis: red arrow for opponent immediate punishment (`PV[0]`), green arrow for book move, plus 4-ply square-diff overlay. Always cancel/abort in-flight search on rapid navigation.

## 3. Shared TypeScript Interfaces (`src/types/contracts.ts`)
```ts
export type Side = 'white' | 'black';

export interface BoardAnnotation {
  arrows: Array<{ from: string; to: string; color: 'green' | 'red' | 'blue' | 'yellow' }>;
  squares: Array<{ square: string; color: 'green' | 'red' | 'blue' | 'yellow' }>;
}

export interface ParsedMoveNode {
  id: string;
  fen: string; // 4-field normalized FEN AFTER this move
  parentFen: string; // 4-field normalized FEN BEFORE this move
  san: string;
  uci: string;
  ply: number;
  comment?: string;
  nags: number[];
  annotations: BoardAnnotation;
  isMainline: boolean;
  children: ParsedMoveNode[];
}

export interface ParsedStudyChapter {
  chapterIndex: number;
  chapterId?: string;
  title: string;
  event?: string;
  orientation: Side;
  startingFen: string; // standard or custom
  isCustomStartFen: boolean;
  totalPlies: number;
  maxDepthPly: number;
  branchCount: number;
  likelyModelGame: boolean; // heuristic: linear game > 28 plies with low branching or game Result/White/Black player headers
  likelyIntroOnly: boolean; // heuristic: < 2 moves
  rootNodes: ParsedMoveNode[];
  rawPgn: string;
}

export interface ParsedStudy {
  studyId: string;
  sourceUrl: string;
  fetchedAt: string;
  chapters: ParsedStudyChapter[];
}

export interface StudyImportOptions {
  targetRepertoireId: string;
  repertoireSide: Side;
  selectedChapterIndices: number[];
  maxPlyDepth: number; // default 22, 0 = unlimited
  includeCustomStartFens: boolean; // default false
  stripModelGames: boolean; // default true
  minReachProbability?: number; // optional frequency pruner using PersonalBookDAG / Explorer
  conflictStrategy: 'ask' | 'keep_existing' | 'overwrite_with_study' | 'keep_both_as_sideline';
}

export interface RepertoireConflict {
  fen: string; // 4-field normalized FEN where both sides have a repertoire move
  repertoireSide: Side;
  existingMoveUci: string;
  existingMoveSan: string;
  incomingMoveUci: string;
  incomingMoveSan: string;
  incomingComment?: string;
  chapterTitle: string;
  resolution?: 'keep_existing' | 'use_incoming' | 'keep_both';
}

export interface StudyMergePreview {
  studyId: string;
  newPositionsCount: number;
  transpositionMergesCount: number;
  prunedBranchesCount: number;
  preservedFsrsCardsCount: number;
  conflicts: RepertoireConflict[];
}

export interface PresetLichessStudy {
  id: string;
  label: string;
  side: Side;
  openingGroup: string;
  url: string;
  notes: string;
}
```

## 4. FastAPI Proxy Contract

* `GET /api/lichess/study/{study_id}` -> Proxies `https://lichess.org/api/study/{study_id}.pgn?comments=true&variations=true&clocks=false&orientation=true` using server `LICHESS_API_TOKEN` (if set), routed through a server-side single-concurrency queue with 60s 429 cooldown. Returns `{ studyId, pgn, fetchedAt, cached: boolean }` with short in-memory/disk TTL cache (e.g. 15 min) to prevent duplicate hits.
* `GET /api/lichess/explorer/{endpoint}` (`lichess` or `masters`) -> Proxies `https://explorer.lichess.ovh/{endpoint}` with Bearer auth + single-concurrency queue + 429 cooldown.

## 5. Preset Lichess Studies (Seed into Study Importer "Quick Presets")

* `dfohWgXs` | Smith-Morra Gambit (38 ch., Mayhem in the Morra) | White | Prune Ch. 1–2 intro
* `019ZNhcv` | Smith-Morra In-Depth (25 ch., sidelines) | White | Prune Ch. 24–25 games
* `j43moXo6` | Sicilian Najdorf Core (8 ch.) | Black | Prune Ch. 1, 6, 8
* `YcFtDNCn` | Sicilian Najdorf Skeleton (5 ch.) | Black | Compact base for Venom expansion
* `ziQkKAAk` | King's Indian Defense (Complete) | Black | Cap depth at ply 28–32
* `r9njbiel` | Scotch Gambit (49 ch., comprehensive) | White | Prune Basics & Memorable Games
* `d05kyFwr` | Scotch Gambit Compact (15 ch.) | White | Tighter core tree
* `eiZ1Cmyl` | French Schlechter 3.Bd3 Core (8 ch.) | White | Fast core repertoire
* `wbF2k2HV` | French Schlechter Ultimate Guide (17 ch.) | White | Sidelines & traps
