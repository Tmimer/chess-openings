import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { createEmptyCard, fsrs, Rating } from 'ts-fsrs';
import { compilePgnToRepertoire, STANDARD_START_FEN, normalizeFen } from '../../src/core/pgnCompiler';
import { createEmptyPersonalBook } from '../../src/core/personalBookEngine';
import {
  StockfishUciBridge,
  compareMoves,
  type UciMessageListener,
  type UciWorkerLike,
} from '../../src/core/stockfishDiffEngine';
import { clearLichessTokenClearedFlag, setLichessToken } from '../../src/core/lichessToken';
import { fromFsrsCard, type NormalizedFen, type SyncPayload } from '../../src/core/types';
import { db, saveRepertoire, syncWithServer } from '../../src/db';
import { mergeImportedIntoRepertoire } from '../../src/components/tree/treeUtils';
import { StudyImportModal } from '../../src/components/studyImport/StudyImportModal';
import { MoveDiffDrawer } from '../../src/components/drill/MoveDiffDrawer';
import { indexGameIntoBook, parsePgnTagsAndMovetext } from '../../src/workers/pgnIndexer.worker';

describe('Wave 2 hardening regressions (P1-1..P1-8)', () => {
  it('P1-2: auto-enables includeCustomStartFens when a study consists mostly of custom-FEN chapters', () => {
    const existing = compilePgnToRepertoire('1. e4 c5 2. d4 *', 'Morra', 'w');
    const customStudyPgn = [
      '[Event "Morra: Chapter 1"]',
      '[Orientation "white"]',
      '[SetUp "1"]',
      '[FEN "rnbqkbnr/pp1ppppp/8/2p5/3PP3/8/PPP2PPP/RNBQKBNR b KQkq - 0 2"]',
      '[Result "*"]',
      '',
      '2... cxd4 3. c3 dxc3 4. Nxc3 *',
      '',
      '[Event "Morra: Chapter 2"]',
      '[Orientation "white"]',
      '[SetUp "1"]',
      '[FEN "rnbqkbnr/pp1ppppp/8/8/3pP3/2P5/PP3PPP/RNBQKBNR b KQkq - 0 3"]',
      '[Result "*"]',
      '',
      '3... Nf6 4. e5 Nd5 5. Nf3 *',
    ].join('\n');

    render(
      <StudyImportModal
        open
        onClose={vi.fn()}
        repertoires={[existing]}
        activeRepertoire={existing}
        onImportComplete={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('source-tab-pgn'));
    fireEvent.change(screen.getByTestId('study-raw-pgn-textarea'), { target: { value: customStudyPgn } });
    fireEvent.click(screen.getByTestId('parse-raw-pgn-btn'));

    expect((screen.getByTestId('triage-custom-fen-toggle') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('chapter-checkbox-0') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('chapter-checkbox-1') as HTMLInputElement).checked).toBe(true);
    cleanup();
  });

  it('P1-3: mergeImportedIntoRepertoire rewrites card.repertoireId and rejects opposite-color cards', () => {
    const whiteRep = compilePgnToRepertoire('1. e4 c5 *', 'My White', 'w', { id: 'rep-white' });
    const importedBlack = compilePgnToRepertoire('1. e4 c5 2. Nf3 d6 *', 'Throwaway', 'b', { id: 'tmp-import' });
    const mergedBlack = mergeImportedIntoRepertoire(whiteRep, importedBlack);
    for (const node of Object.values(mergedBlack.nodes)) {
      if (node.card) {
        expect(node.card.repertoireId).toBe('rep-white');
        expect(node.turn).toBe('w');
      }
    }

    const importedWhite = compilePgnToRepertoire('1. e4 c5 2. Nf3 d6 *', 'Throwaway', 'w', { id: 'tmp-white' });
    const mergedWhite = mergeImportedIntoRepertoire(whiteRep, importedWhite);
    const afterC5 = Object.values(mergedWhite.nodes).find((n) => n.turn === 'w' && n.edges.some((e) => e.san === 'Nf3'));
    expect(afterC5?.card?.repertoireId).toBe('rep-white');
  });

  it('P1-4: syncWithServer returns newly created local repertoires and propagates explicit Lichess token clear', async () => {
    await db.repertoires.clear();
    await db.deletedRepertoires.clear();
    await db.personalBooks.clear();
    localStorage.clear();

    const base = compilePgnToRepertoire('1. e4 *', 'Base', 'w', { id: 'rep-a' });
    const createdMidSync = compilePgnToRepertoire('1. d4 *', 'Created Mid Sync', 'w', { id: 'rep-mid' });
    await saveRepertoire(base);

    setLichessToken('lip_old');
    setLichessToken(''); // explicit clear sets cleared marker

    let sentPayload: SyncPayload | undefined;
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentPayload = JSON.parse(String(init?.body)) as SyncPayload;
      await saveRepertoire(createdMidSync);
      return new Response(
        JSON.stringify({ repertoires: sentPayload.repertoires, syncedAt: 100 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const result = await syncWithServer('', { fetchFn });
    expect(sentPayload?.lichessToken).toBe('');
    expect(result.repertoires.map((r) => r.id)).toEqual(['rep-a', 'rep-mid']);
    clearLichessTokenClearedFlag();
  });

  it('P1-5: StockfishUciBridge ignores info string, recovers from worker error via fallback, and formats mate scores', async () => {
    const commands: string[] = [];
    const listeners = new Set<UciMessageListener>();
    const emit = (line: string) => {
      for (const l of listeners) l({ data: line });
    };
    const fakeWorker: UciWorkerLike = {
      onerror: null,
      addEventListener: (_t, l) => listeners.add(l),
      removeEventListener: (_t, l) => listeners.delete(l),
      postMessage: (cmd: string) => {
        commands.push(cmd);
        if (cmd === 'uci') emit('uciok');
        else if (cmd === 'isready') emit('readyok');
        else if (cmd.startsWith('go ')) {
          // Engine chatter must not trigger sawInfo prematurely; real mate line follows.
          emit('info string NNUE evaluation enabled');
          emit('bestmove a2a3'); // stale duplicate before real info must be ignored
          emit('info depth 10 multipv 1 score mate 2 pv d8h4 g2g3 h4e4');
          emit('bestmove d8h4');
        }
      },
      terminate: vi.fn(),
    };

    const bridge = new StockfishUciBridge(fakeWorker, 3);
    const fen = 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2';
    // White played 1.f3 e5 2.g4?? vs 2.e4
    const diff = await compareMoves(
      'rnbqkbnr/pppp1ppp/8/4p3/8/5P2/PPPPP1PP/RNBQKBNR w KQkq - 0 2',
      'g2g4',
      'e2e4',
      { depth: 6, bridge },
    );
    expect(commands).toContain('setoption name MultiPV value 1');
    expect(diff.userMate).toBe(-2);
    expect(diff.refutationMoveUci).toBe('d8h4');

    // MoveDiffDrawer renders ±M# rather than ±99.90 when mate is present.
    render(<MoveDiffDrawer open onClose={vi.fn()} fen={fen} diff={diff} />);
    expect(screen.getByTestId('user-eval').textContent).toBe('-M2');
    cleanup();

    // Async worker error with allowFallbackOnError recovers cleanly onto the JS fallback worker.
    const crashingWorker: UciWorkerLike = {
      onerror: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      postMessage: (cmd: string) => {
        if (cmd.startsWith('go ')) {
          queueMicrotask(() => crashingWorker.onerror?.({ message: 'WASM compile failed' } as ErrorEvent));
        }
      },
      terminate: vi.fn(),
    };
    const recoveringBridge = new StockfishUciBridge(crashingWorker, 1, 1, { allowFallbackOnError: true });
    const recovered = await recoveringBridge.evaluatePosition(STANDARD_START_FEN, { depth: 2, multiPv: 1 });
    expect(recovered.cancelled).toBe(false);
    expect(recovered.bestMoveUci).toMatch(/^[a-h][1-8][a-h][1-8]/);
  });

  it('P1-6: pgnIndexer strips trailing * result marker and does not inflate rootNode on 0-move PGNs', () => {
    const parsed = parsePgnTagsAndMovetext('[Event "Test"]\n\n1. e4 e5 *\n');
    expect(parsed.moves).toEqual(['e4', 'e5']);

    const book = createEmptyPersonalBook({ username: 'Tester', platform: 'chesscom', color: 'w' });
    const indexed = indexGameIntoBook(
      '[Event "Aborted"]\n[White "Tester"]\n[Black "Opp"]\n[Result "*"]\n\n*\n',
      book,
    );
    expect(indexed).toBe(false);
    expect(book.totalGamesIndexed).toBe(0);
    const root = book.nodes[normalizeFen(STANDARD_START_FEN)];
    expect(root?.totalGames ?? 0).toBe(0);
  });

  it('P1-2 summary: truthfully notes dropped reviewed FSRS cards when use_incoming replaces a reviewed branch', () => {
    const existing = compilePgnToRepertoire('1. e4 c5 2. d4 cxd4 3. c3 *', 'Morra', 'w');
    const afterC5 = Object.keys(existing.nodes).find((f) => f.includes('2p5/4P3') && f.includes(' w ')) as NormalizedFen;
    const afterCxd4 = existing.nodes[existing.nodes[afterC5]!.edges[0]!.nextFen]!.edges[0]!.nextFen;
    const reviewed = fsrs().next(createEmptyCard(new Date('2026-01-01T00:00:00Z')), new Date('2026-01-02T00:00:00Z'), Rating.Good).card;
    existing.nodes[afterCxd4]!.card = fromFsrsCard(reviewed, {
      nodeFen: afterCxd4,
      repertoireId: existing.id,
      lastReviewMs: 1735776000000,
    });

    const pgn = '[Event "S: Open"]\n[Orientation "white"]\n\n1. e4 c5 2. Nf3 d6 3. d4 cxd4 *\n';
    render(
      <StudyImportModal
        open
        onClose={vi.fn()}
        repertoires={[existing]}
        activeRepertoire={existing}
        onImportComplete={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('source-tab-pgn'));
    fireEvent.change(screen.getByTestId('study-raw-pgn-textarea'), { target: { value: pgn } });
    fireEvent.click(screen.getByTestId('parse-raw-pgn-btn'));
    fireEvent.click(screen.getByTestId('triage-continue-btn'));
    fireEvent.click(screen.getByTestId('resolve-use-study-btn'));
    fireEvent.click(screen.getByTestId('conflicts-apply-btn'));

    expect(screen.getByTestId('summary-fsrs-note').textContent).toMatch(/1 reviewed FSRS card on replaced branches was removed/i);
    cleanup();
  });
});
