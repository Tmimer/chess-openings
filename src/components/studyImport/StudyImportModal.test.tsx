import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createEmptyCard, Rating, fsrs } from 'ts-fsrs';
import { compilePgnToRepertoire } from '../../core/pgnCompiler';
import { fromFsrsCard, toFsrsCard } from '../../core/types';
import type { NormalizedFen, Repertoire } from '../../core/types';
import { PRESET_LICHESS_STUDIES } from '../../hooks/useStudyImporter';
import { StudyImportModal } from './StudyImportModal';

afterEach(() => {
  cleanup();
});

const MULTI_CHAPTER_STUDY_PGN = [
  // Ch 1: Intro only
  '[Event "Morra Study: Introduction"]',
  '[Orientation "white"]',
  '[Result "*"]',
  '',
  '1. e4 *',
  '',
  // Ch 2: Main theory with RAV + [%cal]/[%csl] + conflict against 2.d4 vs 2.Nf3
  '[Event "Morra Study: Core Gambit Line"]',
  '[Orientation "white"]',
  '[Result "*"]',
  '',
  '1. e4 c5 2. Nf3! { [%cal Gg1f3] [%csl Gd4] Open Sicilian branch instead of Morra } d6 (2... Nc6 3. d4 cxd4 4. Nxd4) 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6 *',
  '',
  // Ch 3: Model game (named players + 1-0 result + linear)
  '[Event "Morra Study: Kasparov vs Topalov Model Game"]',
  '[White "Kasparov, Garry"]',
  '[Black "Topalov, Veselin"]',
  '[WhiteElo "2812"]',
  '[BlackElo "2700"]',
  '[Result "1-0"]',
  '',
  '1. e4 c5 2. d4 cxd4 3. c3 dxc3 4. Nxc3 Nc6 5. Nf3 d6 6. Bc4 e6 7. O-O Nf6 8. Qe2 Be7 9. Rd1 e5 10. h3 O-O 11. Be3 Be6 12. Bxe6 fxe6 13. Rac1 Rc8 14. b4 a6 15. a4 Qe8 1-0',
  '',
  // Ch 4: Custom start FEN
  '[Event "Morra Study: Endgame Puzzle"]',
  '[SetUp "1"]',
  '[FEN "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"]',
  '[Result "*"]',
  '',
  '1. e4 Ke7 2. Ke2 Ke6 *',
].join('\n');

function makeExistingRepertoire() {
  const rep = compilePgnToRepertoire('1. e4 c5 2. d4 cxd4 3. c3 *', 'Smith-Morra Gambit', 'w');
  const afterC5Fen = Object.keys(rep.nodes).find(
    (fen) => fen.includes('2p5/4P3') && fen.includes(' w '),
  ) as NormalizedFen | undefined;
  if (afterC5Fen) {
    const node = rep.nodes[afterC5Fen]!;
    const reviewed = fsrs().next(
      createEmptyCard(new Date('2026-01-01T00:00:00Z')),
      new Date('2026-01-02T00:00:00Z'),
      Rating.Good,
    ).card;
    node.card = fromFsrsCard(reviewed, {
      nodeFen: node.fen,
      repertoireId: rep.id,
      lastReviewMs: 1735776000000,
    });
  }
  return { rep, afterC5Fen: afterC5Fen! };
}

describe('StudyImportModal (4-step Lichess Study Importer)', () => {
  it('renders all 9 Quick Presets grouped cleanly by White and Black', () => {
    const { rep } = makeExistingRepertoire();
    render(
      <StudyImportModal
        open
        onClose={vi.fn()}
        repertoires={[rep]}
        activeRepertoire={rep}
        onImportComplete={vi.fn()}
      />,
    );

    for (const preset of PRESET_LICHESS_STUDIES) {
      expect(screen.getByTestId(`study-preset-${preset.id}`)).toBeTruthy();
    }
    expect(screen.getByText(/White Repertoires \(6\)/i)).toBeTruthy();
    expect(screen.getByText(/Black Repertoires \(3\)/i)).toBeTruthy();
  });

  it('parses multi-chapter PGN, auto-unchecks Intro/Model Game/Custom FEN, resolves conflicts via keyboard, and preserves FSRS cards', () => {
    const { rep, afterC5Fen } = makeExistingRepertoire();
    const originalCardSnapshot = toFsrsCard(rep.nodes[afterC5Fen]!.card!);
    const onComplete = vi.fn();

    render(
      <StudyImportModal
        open
        onClose={vi.fn()}
        repertoires={[rep]}
        activeRepertoire={rep}
        onImportComplete={onComplete}
      />,
    );

    // Step 1: Switch to Paste PGN tab and parse multi-chapter PGN
    fireEvent.click(screen.getByTestId('source-tab-pgn'));
    fireEvent.change(screen.getByTestId('study-raw-pgn-textarea'), {
      target: { value: MULTI_CHAPTER_STUDY_PGN },
    });
    fireEvent.click(screen.getByTestId('parse-raw-pgn-btn'));

    // Step 2: Chapter Triage smart defaults
    expect(screen.getByTestId('chapter-triage-step')).toBeTruthy();
    expect(screen.getByTestId('chip-intro-only-0')).toBeTruthy();
    expect(screen.getByTestId('chip-model-game-2')).toBeTruthy();
    expect(screen.getByTestId('chip-custom-fen-3')).toBeTruthy();

    expect((screen.getByTestId('chapter-checkbox-0') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('chapter-checkbox-1') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('chapter-checkbox-2') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('chapter-checkbox-3') as HTMLInputElement).checked).toBe(false);

    expect(screen.getByTestId('triage-conflicts-badge').textContent).toContain('1 conflict');

    // Continue to Step 3: Conflict Resolver
    fireEvent.click(screen.getByTestId('triage-continue-btn'));
    expect(screen.getByTestId('conflict-resolver-step')).toBeTruthy();
    expect(screen.getByTestId('conflict-existing-card').textContent).toContain('d4');
    expect(screen.getByTestId('conflict-incoming-card').textContent).toContain('Nf3');
    expect(screen.getByTestId('conflict-incoming-comment').textContent).toContain(
      'Open Sicilian branch',
    );

    // Resolve via keyboard shortcut '3' (Keep Both as Sideline)
    fireEvent.keyDown(window, { key: '3' });
    expect(screen.getByTestId('resolve-keep-both-btn').getAttribute('aria-pressed')).toBe('true');

    // Apply resolutions & merge -> Step 4 Summary
    fireEvent.click(screen.getByTestId('conflicts-apply-btn'));
    expect(screen.getByTestId('import-summary-step')).toBeTruthy();
    expect(onComplete).toHaveBeenCalledTimes(1);

    const [result] = onComplete.mock.calls[0]!;
    const mergedNode = result.repertoire.nodes[afterC5Fen]!;
    expect(mergedNode.edges.map((e: { san: string }) => e.san)).toEqual(['d4', 'Nf3']);
    expect(mergedNode.card?.stability).toBe(originalCardSnapshot.stability);
    expect(mergedNode.card?.lastReviewMs).toBe(1735776000000);
    expect(result.conflictsResolvedCount).toBe(1);
    expect(result.preservedFsrsCardsCount).toBeGreaterThan(0);

    // Click "Start Drilling New Lines"
    fireEvent.click(screen.getByTestId('start-drilling-new-lines-btn'));
    expect(onComplete).toHaveBeenLastCalledWith(result, 'drill-new');
  });

  it('answers two conflicts in the same position separately', () => {
    const { rep, afterC5Fen } = makeExistingRepertoire();
    const onComplete = vi.fn();
    render(
      <StudyImportModal
        open
        onClose={vi.fn()}
        repertoires={[rep]}
        activeRepertoire={rep}
        onImportComplete={onComplete}
      />,
    );
    const chapter = (name: string, moves: string) => `[Event "S: ${name}"]\n[ChapterName "${name}"]\n\n${moves} *\n\n`;
    fireEvent.click(screen.getByTestId('source-tab-pgn'));
    fireEvent.change(screen.getByTestId('study-raw-pgn-textarea'), {
      target: {
        value: chapter('Open', '1. e4 c5 2. Nf3 d6 3. d4 cxd4') + chapter('Closed', '1. e4 c5 2. Nc3 Nc6 3. g3 g6'),
      },
    });
    fireEvent.click(screen.getByTestId('parse-raw-pgn-btn'));
    fireEvent.click(screen.getByTestId('triage-continue-btn'));
    expect(screen.getByTestId('conflict-progress-text').textContent).toContain('1 of 2');

    fireEvent.keyDown(window, { key: '3' }); // 2. Nf3: keep both
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(screen.getByTestId('conflict-incoming-card').textContent).toContain('Nc3');
    expect(screen.getByTestId('resolve-keep-both-btn').getAttribute('aria-pressed')).toBe('false');
    fireEvent.keyDown(window, { key: '1' }); // 2. Nc3: keep mine
    fireEvent.click(screen.getByTestId('conflicts-apply-btn'));

    const [result] = onComplete.mock.calls[0]!;
    const sans = result.repertoire.nodes[afterC5Fen]!.edges.map((e: { san: string }) => e.san);
    expect(sans).toEqual(['d4', 'Nf3']);
  });
});

describe('importing into a new repertoire (E2E_BUGS.md P1-4, P2-3)', () => {
  const black = '[Event "S: One"]\n[Orientation "black"]\n\n1. e4 c5 2. Nf3 d6 3. d4 cxd4 *';

  it('takes the side the study is written for, and ends with the summary', async () => {
    const white = compilePgnToRepertoire('1. e4 *', 'Mine', 'w', { id: 'mine' });
    const onImportComplete = vi.fn();
    const modal = (active: Repertoire, all: Repertoire[]) => (
      <StudyImportModal open onClose={() => {}} repertoires={all} activeRepertoire={active} onImportComplete={onImportComplete} />
    );
    const { rerender } = render(modal(white, [white]));
    fireEvent.change(screen.getByTestId('study-target-repertoire-select'), { target: { value: '__new_study_repertoire__' } });
    fireEvent.click(screen.getByTestId('source-tab-pgn'));
    fireEvent.change(screen.getByTestId('study-raw-pgn-textarea'), { target: { value: black } });
    fireEvent.click(screen.getByTestId('parse-raw-pgn-btn'));
    expect(screen.getByTestId('triage-continue-btn').textContent).toContain('Create Black Repertoire');
    fireEvent.click(screen.getByTestId('triage-continue-btn'));

    const created = (onImportComplete.mock.calls[0]![0] as { repertoire: Repertoire }).repertoire;
    expect(created.color).toBe('b');
    // The app makes the new repertoire the active one; the dialog must not start over because of it.
    rerender(modal(created, [white, created]));
    expect(screen.getByTestId('import-summary-step')).toBeTruthy();
  });

  it('keeps the side the user picked', () => {
    const white = compilePgnToRepertoire('1. e4 *', 'Mine', 'w', { id: 'mine' });
    render(<StudyImportModal open onClose={() => {}} repertoires={[white]} activeRepertoire={white} onImportComplete={() => {}} />);
    fireEvent.change(screen.getByTestId('study-target-repertoire-select'), { target: { value: '__new_study_repertoire__' } });
    fireEvent.click(screen.getByTestId('study-side-white'));
    fireEvent.click(screen.getByTestId('source-tab-pgn'));
    fireEvent.change(screen.getByTestId('study-raw-pgn-textarea'), { target: { value: black } });
    fireEvent.click(screen.getByTestId('parse-raw-pgn-btn'));
    expect(screen.getByTestId('triage-continue-btn').textContent).toContain('Create White Repertoire');
  });
});
