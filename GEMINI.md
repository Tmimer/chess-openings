# Project: VenomRep — Interactive Chess Opening Trainer & Lichess Auto-Builder (PC + Mobile PWA)

## Tech Stack (Strict)
- Frontend: React 19 + TypeScript + Vite + Tailwind CSS (Mobile-first PWA + Desktop Split-Pane)
- Board UI: `chessground` (Tap-to-move + Drag-and-drop, SVG `autoShapes` overlays)
- Chess Logic: `chess.js`
- Spaced Repetition: `ts-fsrs`
- Local Database: `dexie` (IndexedDB)
- Sync Backend: Lightweight Python `FastAPI` + SQLite (`backend/main.py`) with 1-click JSON merge (`GET/POST /api/sync`)
- Engine: Stockfish WASM in Web Worker (`src/workers/stockfish.worker.ts`) — desktop multi-thread/NNUE fallback to single-thread Lite WASM on mobile
- Testing: Vitest + Playwright

## Core Domain Invariants
1. **4-Field Normalized FEN Keys:** Strip halfmove and fullmove counters (`fen.split(' ').slice(0, 4).join(' ')`) for all `RepertoireNode` keys so transpositions across move orders merge into a single DAG node and share one FSRS schedule.
2. **Lichess Explorer Rate-Limited Queue:** Queries to `https://explorer.lichess.ovh/lichess` and `/masters` MUST go through a serialized single-concurrency queue with IndexedDB caching and 60s backoff on HTTP 429.
3. **Venom Score Formula:** Candidate repertoire moves are scored by combining Lichess win-rate in the target rating bracket, decisiveness (`1 - drawRate`), a surprise bonus for moves with `1.5% <= pickRate <= 15%`, and a Stockfish soundness gate (`evalLoss <= maxEvalDrop`).
4. **Visual Position Diffing:** When comparing two moves (e.g., User Mistake vs. Repertoire Move), compute a 4-ply Stockfish continuation for both branches. Render a red arrow for the opponent's immediate `PV[0]` refutation to the mistake, a green arrow for the book move, and a square-diff overlay comparing piece occupation, castling rights, and attacked squares after 4 plies.
5. **3-Tier FSRS Second-Chance Protocol:**
   - 1st try correct -> `Rating.Good` (or `Rating.Easy` if `< 2500ms`).
   - 1st try wrong -> bounce piece back, highlight origin square hint, allow 2nd try. Even if 2nd try succeeds, flag as `AssistedRecall`, grade `Rating.Again` in FSRS, and append node to the mandatory end-of-session cold re-drill queue.
   - 2nd try wrong -> reveal green move arrow + comments, force user to play the move on board, grade `Rating.Again`, require 2 cold hits to clear session.