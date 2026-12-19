import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { builderButton } from './helpers';

const MULTI_CHAPTER_PGN = [
  '[Event "Morra Study: Introduction"]',
  '[Orientation "white"]',
  '[Result "*"]',
  '',
  '1. e4 *',
  '',
  '[Event "Morra Study: Open Sicilian Counter-Weapon"]',
  '[Orientation "white"]',
  '[Result "*"]',
  '',
  '1. e4 c5 2. Nf3! { [%cal Gg1f3,Rd7d5] [%csl Gd4] Sharp alternative to Morra } d6 (2... Nc6 3. d4 cxd4 4. Nxd4) 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6 *',
  '',
  '[Event "Morra Study: Kasparov vs Topalov Model Game"]',
  '[White "Kasparov, Garry"]',
  '[Black "Topalov, Veselin"]',
  '[WhiteElo "2812"]',
  '[BlackElo "2700"]',
  '[Result "1-0"]',
  '',
  '1. e4 c5 2. d4 cxd4 3. c3 dxc3 4. Nxc3 Nc6 5. Nf3 d6 6. Bc4 e6 7. O-O Nf6 8. Qe2 Be7 9. Rd1 e5 10. h3 O-O 11. Be3 Be6 12. Bxe6 fxe6 13. Rac1 Rc8 14. b4 a6 15. a4 Qe8 1-0',
  '',
  '[Event "Morra Study: Endgame Puzzle"]',
  '[SetUp "1"]',
  '[FEN "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"]',
  '[Result "*"]',
  '',
  '1. e4 Ke7 2. Ke2 Ke6 *',
].join('\n');

async function clickSquare(page: Page, board: Locator, square: string, orientation: 'w' | 'b' = 'w') {
  const box = await board.boundingBox();
  if (!box) throw new Error('Board bounding box not available');
  const file = square.charCodeAt(0) - 97;
  const rank = Number(square[1]) - 1;
  const col = orientation === 'w' ? file : 7 - file;
  const row = orientation === 'w' ? 7 - rank : rank;
  await page.mouse.click(box.x + (col + 0.5) * (box.width / 8), box.y + (row + 0.5) * (box.height / 8));
}

async function playTapMove(page: Page, board: Locator, from: string, to: string, orientation: 'w' | 'b' = 'w') {
  await clickSquare(page, board, from, orientation);
  await clickSquare(page, board, to, orientation);
}

test.describe('Overnight UI E2E Flows (Study Import, Blitz Drill, Visual Diff, Builder, Harvester)', () => {
  test('1) Study Import Wizard: 9 presets, multi-chapter triage, visual conflict resolver, and Start Drilling New Lines', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/');
    await expect(page.getByTestId('board-wrapper')).toBeVisible();

    // Open Study Importer
    await page.getByTestId('study-import-btn').click();
    await expect(page.getByTestId('study-import-modal')).toBeVisible();

    // Verify all 9 curated Lichess study presets exist
    for (const id of [
      'dfohWgXs',
      '019ZNhcv',
      'r9njbiel',
      'd05kyFwr',
      'eiZ1Cmyl',
      'wbF2k2HV',
      'j43moXo6',
      'YcFtDNCn',
      'ziQkKAAk',
    ]) {
      await expect(page.getByTestId(`study-preset-${id}`)).toBeVisible();
    }

    // Paste multi-chapter PGN and parse
    await page.getByTestId('source-tab-pgn').click();
    await page.getByTestId('study-raw-pgn-textarea').fill(MULTI_CHAPTER_PGN);
    await page.getByTestId('parse-raw-pgn-btn').click();

    // Step 2: Chapter Triage smart defaults
    await expect(page.getByTestId('chapter-triage-step')).toBeVisible();
    await expect(page.getByTestId('chip-intro-only-0')).toBeVisible();
    await expect(page.getByTestId('chip-model-game-2')).toBeVisible();
    await expect(page.getByTestId('chip-custom-fen-3')).toBeVisible();
    await expect(page.getByTestId('chapter-checkbox-0')).not.toBeChecked();
    await expect(page.getByTestId('chapter-checkbox-1')).toBeChecked();
    await expect(page.getByTestId('chapter-checkbox-2')).not.toBeChecked();
    await expect(page.getByTestId('chapter-checkbox-3')).not.toBeChecked();
    await expect(page.getByTestId('triage-conflicts-badge')).toContainText('1 conflict');

    // Step 3: Conflict Resolver
    await page.getByTestId('triage-continue-btn').click();
    await expect(page.getByTestId('conflict-resolver-step')).toBeVisible();
    await expect(page.getByTestId('conflict-mini-board')).toBeVisible();
    await expect(page.getByTestId('conflict-incoming-comment')).toContainText('Sharp alternative to Morra');

    // Resolve via keyboard shortcut '3' (Keep Both)
    await page.keyboard.press('3');
    await expect(page.getByTestId('resolve-keep-both-btn')).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('conflicts-apply-btn').click();

    // Step 4: Summary + Start Drilling New Lines
    await expect(page.getByTestId('import-summary-step')).toBeVisible();
    await expect(page.getByTestId('summary-conflicts-resolved')).toContainText('1');
    await page.getByTestId('start-drilling-new-lines-btn').click();

    await expect(page.getByTestId('study-import-modal')).toBeHidden();
    await expect(page.getByTestId('study-import-toast')).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test('2) Blitz Zero-Hint Drill Mode, 3-Tier Second Chance, Weak Queue Pill, and 4-Ply Visual Diff Toggle', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/');
    const board = page.getByTestId('board-wrapper').first();
    await expect(board).toBeVisible();

    // Zero-Hint active by default
    await expect(board).toHaveAttribute('data-zero-hint', 'true');
    await expect(board).toHaveAttribute('data-show-dests', 'false');
    await expect(page.getByTestId('zero-hint-indicator')).toBeVisible();

    // Clicking e2 renders 0 visible legal-move destination dots
    await clickSquare(page, board, 'e2');
    await expect(board.locator('square.move-dest')).toHaveCount(0);

    // Toggle Show Legal Move Hints ON -> dots appear -> toggle OFF
    await page.getByTestId('drill-settings-btn').click();
    const hintsSwitch = page.getByTestId('toggle-legal-move-hints');
    await expect(hintsSwitch).not.toBeChecked();
    await hintsSwitch.click();
    await expect(board).toHaveAttribute('data-zero-hint', 'false');
    await expect(board).toHaveAttribute('data-show-dests', 'true');
    await hintsSwitch.click();
    await page.getByTestId('drill-settings-btn').click();
    await expect(board).toHaveAttribute('data-zero-hint', 'true');

    // 1st wrong attempt (h2 -> h3) -> Second Chance badge + origin-only hint on e2 + zero comment leak
    await playTapMove(page, board, 'h2', 'h3');
    await expect(page.getByTestId('second-chance-badge')).toBeVisible();
    await expect(page.getByTestId('highlight-hint')).toHaveAttribute('data-square', 'e2');
    await expect(page.getByTestId('book-comment')).toHaveCount(0);

    // The comparison would give the answer away: not before the position is revealed or solved.
    await expect(page.getByRole('button', { name: 'Why Was My Move Bad?' })).toBeDisabled();

    // 2nd wrong attempt (a2 -> a3) -> Forced Replay badge + Weak Queue header pill
    await playTapMove(page, board, 'a2', 'a3');
    await expect(page.getByTestId('forced-replay-badge')).toBeVisible();
    await expect(page.getByTestId('weak-queue-pill')).toContainText('Weak Queue: 1');

    // Open 4-Ply Visual Diff Drawer & toggle Square-Diff Overlay
    await page.getByRole('button', { name: 'Why Was My Move Bad?' }).click();
    await expect(page.getByTestId('move-diff-drawer')).toBeVisible();
    const overlayToggle = page.getByTestId('toggle-square-diff-overlay');
    await expect(overlayToggle).toBeVisible({ timeout: 15_000 });
    await expect(overlayToggle).toHaveAttribute('aria-pressed', 'true');
    await overlayToggle.click();
    await expect(overlayToggle).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.press('Escape');

    // Physical replay e2->e4
    await playTapMove(page, board, 'e2', 'e4');
    await expect(page.getByRole('button', { name: 'Next' })).toBeEnabled();
    expect(pageErrors).toEqual([]);
  });

  test('3) Venom Builder Locked Trunk, Lichess Auth Status Pill, Personal Harvester Filters & Zero Horizontal Overflow', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/');
    await expect(page.getByTestId('board-wrapper')).toBeVisible();

    // Venom Builder Locked Trunk & Sharpness Weight
    await builderButton(page).click();
    await expect(page.getByTestId('locked-trunk-badge')).toContainText('Locked Trunk');
    await expect(page.getByTestId('sharpness-weight-slider')).toBeVisible();
    await page.keyboard.press('Escape');

    // Settings Drawer Lichess Auth Status Pill
    await page.getByTestId('backup-settings-btn').click();
    await expect(page.getByTestId('lichess-auth-status-pill')).toContainText(/Missing Token/i);
    await page.getByTestId('lichess-token-input').fill('lip_e2e_test_token');
    await page.getByTestId('save-lichess-token-btn').click();
    await expect(page.getByTestId('lichess-auth-status-pill')).toContainText('Authenticated');
    await page.getByTestId('clear-lichess-token-btn').click();
    await page.getByTestId('backup-settings-btn').click();

    // PersonalBookStudio Filters & Zero Horizontal Overflow
    const desktopTab = page.getByTestId('my-games-leaks-tab');
    const mobileTab = page.getByTestId('mobile-personal-tab');
    if (await desktopTab.isVisible().catch(() => false)) {
      await desktopTab.click();
    } else {
      await mobileTab.click();
    }
    await expect(page.getByTestId('personal-harvester-filters')).toBeVisible();
    await page.getByTestId('date-range-6m').click();
    await expect(page.getByTestId('date-range-6m')).toHaveAttribute('aria-checked', 'true');

    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(hasHorizontalOverflow).toBe(false);
    expect(pageErrors).toEqual([]);
  });
});
