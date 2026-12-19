import { expect, test } from '@playwright/test'
import type { Page, TestInfo } from '@playwright/test'
import { Chess } from 'chess.js'
import { builderButton, revealTree, routeExplorer, syncButton } from './helpers'
import type { LichessExplorerMove, LichessExplorerResponse } from '../../src/core/lichessAutoBuilder'
import type { Repertoire, SyncPayload } from '../../src/core/types'

/* -------------------------------------------------------------------------- */
/* Deterministic Lichess Explorer mock                                        */
/* -------------------------------------------------------------------------- */

/** Board + side to move: enough to identify a position for the mock. */
function posKey(fen: string): string {
  return fen.trim().split(/\s+/).slice(0, 2).join(' ')
}

const START = posKey('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w')
const AFTER_E4 = posKey('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b')

/**
 * Explorer move with complete precomputed engine data (`evalLossCp`, `evalCp`, sharp MultiPV),
 * so the Auto-Builder never needs Stockfish for it and the crawl is deterministic.
 */
function move(uci: string, san: string, games: number, opts: { winShare?: number; lossCp?: number } = {}): LichessExplorerMove {
  const win = opts.winShare ?? 0.52
  const white = Math.round(games * win)
  const draws = Math.round(games * 0.14)
  return {
    uci,
    san,
    white,
    draws,
    black: Math.max(0, games - white - draws),
    averageRating: 1900,
    evalCp: 25,
    evalLossCp: opts.lossCp ?? 0,
    multiPvEvalsCp: [-25, -95, -150],
  }
}

function response(moves: LichessExplorerMove[]): LichessExplorerResponse {
  return {
    white: moves.reduce((s, m) => s + m.white, 0),
    draws: moves.reduce((s, m) => s + m.draws, 0),
    black: moves.reduce((s, m) => s + m.black, 0),
    moves,
  }
}

const FIXTURES: Record<string, LichessExplorerResponse> = {
  [START]: response([
    move('e2e4', 'e4', 6000),
    move('d2d4', 'd4', 3000),
    // 1 game, 100% wins: a fluke the sample-size gate must reject
    { ...move('g2g4', 'g4', 1), white: 1, draws: 0, black: 0 },
  ]),
  [AFTER_E4]: response([
    move('c7c5', 'c5', 7000, { winShare: 0.46 }),
    move('e7e5', 'e5', 6000, { winShare: 0.47 }),
    move('e7e6', 'e6', 2500, { winShare: 0.46 }),
    move('c7c6', 'c6', 1800, { winShare: 0.47 }),
  ]),
}

function mockExplorerFor(rawFen: string | null): LichessExplorerResponse {
  const fen = rawFen ?? 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'
  const fixture = FIXTURES[posKey(fen)]
  if (fixture) return fixture
  let chess: Chess
  try {
    const parts = fen.trim().split(/\s+/)
    chess = new Chess(parts.length >= 6 ? fen : `${parts.slice(0, 4).join(' ')} 0 1`)
  } catch {
    return response([])
  }
  const counts = [6400, 2200, 1200, 250]
  return response(
    chess
      .moves({ verbose: true })
      .slice(0, 4)
      .map((m, i) => move(`${m.from}${m.to}${m.promotion ?? ''}`, m.san, counts[i]!, { lossCp: i * 5 })),
  )
}

async function mockLichessExplorer(page: Page): Promise<void> {
  await routeExplorer(page, mockExplorerFor)
}

/** Mock `/api/sync`; `sync()` clicks the Sync button and returns the posted repertoires. */
async function mockSync(page: Page): Promise<{ sync: () => Promise<Repertoire[]> }> {
  await page.route('**/api/sync*', async (route) => {
    const req = route.request()
    const body: SyncPayload =
      req.method() === 'POST'
        ? { ...(req.postDataJSON() as SyncPayload), syncedAt: Date.now() }
        : { repertoires: [], syncedAt: Date.now() }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })
  return {
    async sync() {
      const posted = page.waitForRequest((r) => r.url().includes('/api/sync') && r.method() === 'POST')
      await syncButton(page).click()
      return ((await posted).postDataJSON() as SyncPayload).repertoires
    },
  }
}

function desktopOnly(testInfo: TestInfo) {
  test.skip(testInfo.project.name !== 'desktop-chromium', 'Header builder/tree controls are desktop layout')
}

/* -------------------------------------------------------------------------- */
/* Board helpers                                                              */
/* -------------------------------------------------------------------------- */

async function playMove(page: Page, from: string, to: string): Promise<void> {
  // Drill positions open with the opponent's lead-in move animated; wait until Chessground has committed manipulable state.
  await expect(page.getByTestId('board-wrapper').first()).toHaveAttribute('data-interactive', 'true')
  await expect(page.locator('.cg-wrap.manipulable').first()).toBeVisible()
  const board = page.locator('cg-board').first()
  await board.scrollIntoViewIfNeeded()
  const box = (await board.boundingBox())!
  const black = ((await page.locator('.cg-wrap').first().getAttribute('class')) ?? '').includes('orientation-black')
  const center = (sq: string) => {
    const file = sq.charCodeAt(0) - 97
    const rank = Number(sq[1]) - 1
    const col = black ? 7 - file : file
    const row = black ? rank : 7 - rank
    const cell = box.width / 8
    return { x: box.x + (col + 0.5) * cell, y: box.y + (row + 0.5) * cell }
  }
  const o = center(from)
  await page.mouse.click(o.x, o.y)
  // Wait for Chessground selection (works in both Zero-Hint Drill Mode and Sandbox Mode).
  await expect(page.locator('cg-board square.selected').first()).toBeAttached()
  const d = center(to)
  await page.mouse.click(d.x, d.y)
}

async function openBuilder(page: Page) {
  await builderButton(page).click()
  const modal = page.getByTestId('auto-builder-modal')
  await expect(modal).toBeVisible()
  return modal
}

async function mergeAndSave(page: Page) {
  const modal = page.getByTestId('auto-builder-modal')
  await expect(modal.getByTestId('builder-ready-summary')).toBeVisible({ timeout: 30_000 })
  await modal.getByRole('button', { name: /merge & save repertoire/i }).click()
  await expect(modal).toBeHidden()
}

const byName = (reps: Repertoire[], name: string) => reps.find((r) => r.name === name)!
const edgeUcis = (rep: Repertoire, fen: string) => (rep.nodes[fen as keyof typeof rep.nodes]?.edges ?? []).map((e) => e.uci).sort()

/* -------------------------------------------------------------------------- */
/* Venom Auto-Builder anchor modes                                            */
/* -------------------------------------------------------------------------- */

test.describe('Venom Auto-Builder anchor modes', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    desktopOnly(testInfo)
    await mockLichessExplorer(page)
  })

  test('Mode A: locked Smith-Morra stem is preserved while the crawl extends the tabiya', async ({ page }) => {
    const { sync } = await mockSync(page)
    await page.goto('/')
    const before = byName(await sync(), 'Smith-Morra Gambit')

    const modal = await openBuilder(page)
    await expect(modal.getByTestId('anchor-mode-tabiya')).toHaveAttribute('aria-pressed', 'true')
    await expect(modal.getByTestId('locked-stem-summary')).toContainText('1.e4 c5 2.d4 cxd4 3.c3 dxc3 4.Nxc3')
    await modal.getByRole('button', { name: /auto-crawl repertoire/i }).click()
    await mergeAndSave(page)

    const after = byName(await sync(), 'Smith-Morra Gambit')
    // Every pre-anchor stem position keeps exactly its original moves (move 1 untouched).
    const stem = ['e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3']
    const walk = new Chess()
    for (const san of stem) {
      const fen = walk.fen().split(' ').slice(0, 4).join(' ')
      expect(edgeUcis(after, fen), `edges before ${san}`).toEqual(edgeUcis(before, fen))
      walk.move(san)
    }
    expect(Object.keys(after.nodes).length).toBeGreaterThan(Object.keys(before.nodes).length)
  })

  test('Mode B: anchors at the position selected in the Variation Tree', async ({ page }) => {
    await page.goto('/')
    await revealTree(page)
    await page.getByTestId('tree-node-d2d4').first().click()

    const modal = await openBuilder(page)
    await modal.getByTestId('anchor-mode-current-board').click()
    const afterD4 = posKey('rnbqkbnr/pp1ppppp/8/2p5/3PP3/8/PPP2PPP/RNBQKBNR b')
    await expect(modal.getByTestId('effective-anchor-fen')).toContainText(afterD4)
    await expect(modal.getByTestId('current-board-anchor-panel')).toContainText('2.d4')

    await modal.getByRole('button', { name: /start cyborg mode/i }).click()
    await expect(modal.getByTestId('cyborg-panel')).toBeVisible({ timeout: 30_000 })
    await expect(modal.getByTestId('cyborg-line')).toContainText('2.d4')
  })

  test('Mode C: finds uncovered opponent replies after the tabiya and fills them', async ({ page }) => {
    const { sync } = await mockSync(page)
    await page.goto('/')
    const before = byName(await sync(), 'Smith-Morra Gambit')

    const modal = await openBuilder(page)
    await modal.getByTestId('anchor-mode-fill-gaps').click()
    await expect(modal.getByTestId('fill-gaps-anchor-panel')).toContainText('4.Nxc3')
    await modal.getByRole('button', { name: /auto-crawl repertoire/i }).click()

    const gaps = modal.getByTestId('ready-discovered-gaps')
    await expect(gaps).toBeVisible({ timeout: 30_000 })
    expect(await gaps.locator('li').count()).toBeGreaterThan(0)
    await mergeAndSave(page)

    const after = byName(await sync(), 'Smith-Morra Gambit')
    expect(Object.keys(after.nodes).length).toBeGreaterThan(Object.keys(before.nodes).length)
  })

  test('rejects a 1-game 100% fluke as a Cyborg candidate', async ({ page }) => {
    await page.goto('/')
    const modal = await openBuilder(page)
    await modal.getByTestId('anchor-mode-current-board').click()
    // Even at the loosest preset, 1 game is far below the gate.
    await modal.getByTestId('min-candidate-games-select').selectOption('250')
    await modal.getByRole('button', { name: /start cyborg mode/i }).click()

    await expect(modal.getByTestId('cyborg-candidate-e2e4')).toBeVisible({ timeout: 30_000 })
    await expect(modal.getByTestId('candidate-games-badge-e2e4')).toContainText('6,000 games')
    await expect(modal.getByTestId('cyborg-candidate-g2g4')).toHaveCount(0)
  })
})

/* -------------------------------------------------------------------------- */
/* Drill Arena: real Stockfish diff drawer + Sandbox MultiPV                  */
/* -------------------------------------------------------------------------- */

test.describe('Drill Arena with real Stockfish', () => {
  test('diff drawer shows user-side evals and real move numbers; Sandbox MultiPV lines are playable', async ({
    page,
  }) => {
    test.setTimeout(90_000)
    await page.goto('/')
    const status = page.getByTestId('status-title')

    // Card 1 (start): play the book move 1.e4, then go to card 2 (1.e4 c5, book 2.d4).
    await playMove(page, 'e2', 'e4')
    await expect(status).toContainText(/correct/i)
    await page.getByRole('button', { name: 'Next' }).click()
    await expect(page.getByTestId('progress')).toContainText('2')

    // A strong non-book move: 2.Nf3 (Stockfish rates it at least as well as the Morra).
    await playMove(page, 'g1', 'f3')
    await expect(status).toContainText(/one more try/i)
    // The comparison names the book move: only once the position is solved.
    const why = page.getByRole('button', { name: 'Why Was My Move Bad?' })
    await expect(why).toBeDisabled()
    await playMove(page, 'd2', 'd4')
    await expect(status).toContainText(/correct/i)
    await why.click()

    const drawer = page.getByTestId('move-diff-drawer')
    await expect(drawer).toBeVisible()
    const userEval = drawer.getByTestId('user-eval')
    await expect(userEval).toBeVisible({ timeout: 60_000 })
    // Non-inverted perspective: 2.Nf3 is good for White (the old bug showed about -0.52).
    await expect(userEval).toHaveText(/^\+/)
    // Real move numbers: Black's reply after 2.Nf3 is "2...", not "1...".
    await expect(drawer.getByTestId('user-line')).toHaveText(/^2\.\.\./)
    await expect(drawer.getByTestId('book-line')).toHaveText(/^2\.\.\./)
    await drawer.getByRole('button', { name: 'Close' }).click()
    await expect(drawer).toBeHidden()

    // Sandbox: live MultiPV 3 from the drill position, then play a PV move on the board.
    await page.getByRole('button', { name: 'Sandbox Mode' }).click()
    const panel = page.getByTestId('stockfish-analysis-panel')
    await expect(panel).toBeVisible()
    const line1 = panel.getByTestId('multipv-line-1')
    await expect(line1).toBeVisible({ timeout: 60_000 })
    // First PV move is White's 2nd move from the drill position (not "1.").
    await expect(panel.getByTestId('pv-move-1-0')).toHaveText(/^2\.\s*\S/)
    const piecesBefore = await page.locator('cg-board').first().innerHTML()
    await panel.getByTestId('pv-move-1-0').click()
    await expect.poll(async () => page.locator('cg-board').first().innerHTML()).not.toBe(piecesBefore)
    await expect(panel.getByTestId('reset-to-drill-btn')).toBeEnabled()
  })
})

/* -------------------------------------------------------------------------- */
/* Variation Tree views + inline annotations                                  */
/* -------------------------------------------------------------------------- */

test.describe('Variation Tree', () => {
  test('switches Context and Study views and saves an inline comment + [%cal] arrow', async ({ page }, testInfo) => {
    desktopOnly(testInfo)
    const { sync } = await mockSync(page)
    await page.goto('/')

    await revealTree(page)
    await page.getByTestId('tree-mode-study').click()
    await expect(page.getByTestId('study-notation-table')).toBeVisible()
    await page.getByTestId('tree-mode-context').click()
    await expect(page.getByTestId('context-view')).toBeVisible()

    await page.getByRole('button', { name: 'Edit notes for e4' }).first().click()
    const editor = page.getByTestId('edge-editor-e2e4')
    await editor.getByLabel('Comment for e4').fill('E2E: grab the centre')
    await editor.getByLabel('[%cal] Arrows for e4').fill('Ge2e4')
    await editor.getByRole('button', { name: 'Save Notes' }).click()
    await expect(editor).toBeHidden()

    const rep = byName(await sync(), 'Smith-Morra Gambit')
    const e4 = rep.nodes[rep.rootFen]!.edges.find((e) => e.uci === 'e2e4')!
    expect(e4.comment).toBe('E2E: grab the centre')
    expect(e4.annotations.arrows).toContainEqual(expect.objectContaining({ orig: 'e2', dest: 'e4' }))
  })
})

/* -------------------------------------------------------------------------- */
/* PersonalBookStudio: Black games while a White repertoire is active         */
/* -------------------------------------------------------------------------- */

test.describe('PersonalBookStudio color safety', () => {
  test('injects Black leak upgrades into a Black repertoire, leaving the active White one untouched', async ({
    page,
  }, testInfo) => {
    desktopOnly(testInfo)
    test.setTimeout(120_000)
    await mockLichessExplorer(page)
    const { sync } = await mockSync(page)

    await page.route('https://api.chess.com/pub/player/*/games/archives', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ archives: ['https://api.chess.com/pub/player/hikaru/games/2025/09'] }),
      }),
    )
    await page.route('https://api.chess.com/pub/player/*/games/2025/09', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        // Hikaru plays Black: 1.e4 c5 2.c3 Nf6 and loses every game (a leak at 1...c5).
        body: JSON.stringify({
          games: Array.from({ length: 6 }, (_, i) => ({
            url: `https://www.chess.com/game/live/${2000 + i}`,
            pgn: `[White "Opp${i}"]\n[Black "Hikaru"]\n[Result "1-0"]\n\n1. e4 c5 2. c3 Nf6 1-0`,
            end_time: 1726000000 + i * 600,
            rules: 'chess',
            time_class: 'blitz',
            white: { username: `Opp${i}`, rating: 2150, result: 'win' },
            black: { username: 'Hikaru', rating: 2150, result: 'checkmated' },
          })),
        }),
      }),
    )

    await page.goto('/')
    const before = await sync()
    const whiteBefore = byName(before, 'Smith-Morra Gambit')

    await page.getByTestId('my-games-leaks-tab').click()
    const studio = page.getByTestId('personal-book-studio')
    await expect(studio).toBeVisible()
    await studio.getByTestId('color-toggle-b').click()
    await studio.getByTestId('chesscom-username-input').fill('Hikaru')
    await studio.getByTestId('stream-history-btn').click()

    const card = studio.getByTestId('insight-task-card').first()
    await expect(card).toBeVisible({ timeout: 90_000 })
    await expect(studio.getByTestId('inject-color-notice')).toContainText('Smith-Morra Gambit')
    const target = studio.getByTestId('inject-target-select')
    await expect(target.locator('option:checked')).toHaveText('Sicilian Najdorf & Dragon')

    await card.getByTestId('inject-drill-btn').click()
    await expect(studio).toBeHidden({ timeout: 15_000 })

    const after = await sync()
    const blackBefore = byName(before, 'Sicilian Najdorf & Dragon')
    const blackAfter = byName(after, 'Sicilian Najdorf & Dragon')
    expect(Object.keys(blackAfter.nodes).length).toBeGreaterThan(Object.keys(blackBefore.nodes).length)
    const whiteAfter = byName(after, 'Smith-Morra Gambit')
    expect(Object.keys(whiteAfter.nodes).length).toBe(Object.keys(whiteBefore.nodes).length)
    expect(whiteAfter.color).toBe('w')
    expect(blackAfter.color).toBe('b')
  })
})

/* -------------------------------------------------------------------------- */
/* Repertoire management + editing from the board                            */
/* -------------------------------------------------------------------------- */

test.describe('Repertoire management', () => {
  test.beforeEach(async ({ page: _page }, testInfo) => desktopOnly(testInfo))

  test('create a blank repertoire, add a Sandbox line, drill it, preview from the tree, rename and delete', async ({
    page,
  }) => {
    await page.goto('/')
    const selector = page.getByTestId('repertoire-selector')

    await page.getByTestId('manage-repertoires-btn').click()
    await page.getByLabel('New repertoire name').fill('E2E French')
    await page.getByLabel('New repertoire color').selectOption('b')
    await page.getByTestId('create-repertoire-btn').click()
    await expect(selector.locator('option:checked')).toHaveText('E2E French (Black)')
    await expect(page.getByTestId('session-complete')).toContainText('This repertoire is empty')

    // Play 1.e4 e6 in Sandbox and add it.
    await page.getByTestId('open-sandbox-btn').click()
    await playMove(page, 'e2', 'e4')
    await playMove(page, 'e7', 'e6')
    await expect(page.getByTestId('add-line-btn')).toContainText('+2')
    await page.getByTestId('add-line-btn').click()
    await expect(page.getByTestId('add-line-note')).toContainText('Added 2 moves')
    await expect(page.getByTestId('due-cards-badge')).toContainText('Due: 1')

    // Leave Sandbox and drill the new position (after the animated 1.e4 lead-in).
    await page.getByRole('button', { name: 'Sandbox Mode' }).click()
    await page.getByTestId('start-due-drill-btn').click()
    await playMove(page, 'e7', 'e6')
    await expect(page.getByTestId('status-title')).toHaveText(/Correct/)

    // Clicking a position in the tree shows it on the board.
    await page.getByTestId('tree-root-node').click({ position: { x: 12, y: 12 } })
    await expect(page.getByTestId('status-title')).toHaveText('Sandbox mode')
    await revealTree(page)
    await expect(page.getByTestId('tree-node-e2e4').first()).toBeVisible()
    await page.getByTestId('tree-node-e2e4').first().click()
    // The sandbox knows how the position came about, so the line can be stepped back.
    await expect(page.getByTestId('sandbox-line')).toContainText('e4')
    await page.keyboard.press('ArrowLeft')
    await expect(page.getByTestId('sandbox-line')).toContainText('Play moves on the board')

    // Rename, then delete with confirmation.
    await page.getByTestId('manage-repertoires-btn').click()
    await page.getByLabel('Repertoire name', { exact: true }).fill('E2E French Defence')
    await page.getByTestId('rename-repertoire-btn').click()
    await expect(selector.locator('option:checked')).toHaveText('E2E French Defence (Black)')
    await page.getByTestId('delete-repertoire-btn').click()
    await page.getByTestId('confirm-delete-repertoire-btn').click()
    await expect(selector.locator('option', { hasText: 'E2E French' })).toHaveCount(0)
    await expect(selector.locator('option:checked')).toHaveText('Smith-Morra Gambit (White)')
  })
})

/* -------------------------------------------------------------------------- */
/* Progress view                                                              */
/* -------------------------------------------------------------------------- */

test.describe('Progress view', () => {
  test('opens from the workspace tab and shows the schedule for one or all repertoires', async ({ page }, testInfo) => {
    await page.goto('/')
    const tab =
      testInfo.project.name === 'desktop-chromium'
        ? page.getByTestId('progress-tab')
        : page.getByTestId('mobile-progress-tab')
    await tab.click()
    const view = page.getByTestId('progress-view')
    await expect(view).toBeVisible()
    await expect(page.getByTestId('stat-due')).toContainText('of 40 positions')
    await expect(page.getByTestId('forecast-day-0')).toHaveAttribute('aria-label', /Today: \d+ due/)
    await page.getByTestId('progress-scope-all').click()
    await expect(page.getByTestId('progress-repertoire-table')).toContainText('Sicilian Najdorf')
    // No horizontal page scroll on any layout.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })
})
