import { expect, test } from '@playwright/test'
import type { Locator, Page, Route } from '@playwright/test'
import { Chess } from 'chess.js'
import type { LichessExplorerMove, LichessExplorerResponse } from '../../src/core/lichessAutoBuilder'
import type { SyncPayload } from '../../src/core/types'

const STANDARD_START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'

const SEEDED_REPERTOIRES = [
  'Smith-Morra Gambit',
  'Scotch Gambit',
  'Sicilian Najdorf & Dragon',
  "King's Indian Defense",
] as const

const SAMPLE_IMPORT_PGN = [
  '[Event "E2E Italian Variation"]',
  '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 (3... Nf6 4. Ng5 {Fried Liver pressure}) *',
].join('\n')

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeSixFieldFen(rawFen: string | null): string {
  if (!rawFen) return STANDARD_START_FEN
  const parts = rawFen.trim().split(/\s+/)
  if (parts.length >= 6) return parts.slice(0, 6).join(' ')
  if (parts.length >= 4) return `${parts.slice(0, 4).join(' ')} 0 1`
  return STANDARD_START_FEN
}

function buildMockExplorerResponse(rawFen: string | null): LichessExplorerResponse {
  const fen = normalizeSixFieldFen(rawFen)

  if (fen.startsWith('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w')) {
    return {
      white: 7900,
      draws: 2620,
      black: 4940,
      moves: [
        { uci: 'e2e4', san: 'e4', white: 5200, draws: 1600, black: 3200, averageRating: 1850, evalCp: 28 },
        { uci: 'd2d4', san: 'd4', white: 2100, draws: 900, black: 1500, averageRating: 1860, evalCp: 24 },
        { uci: 'c2c4', san: 'c4', white: 420, draws: 100, black: 180, averageRating: 1880, evalCp: 18 },
        { uci: 'b2b4', san: 'b4', white: 180, draws: 20, black: 60, averageRating: 1820, evalCp: -15 },
      ],
    }
  }

  // 1.e4 c5: realistic Sicilian replies so PersonalBook scans (real Stockfish evalDropCp) find a
  // clearly sound upgrade (2.Nf3) for the user's losing 2.c3 habit.
  if (fen.startsWith('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w')) {
    return {
      white: 9900,
      draws: 2300,
      black: 7800,
      moves: [
        { uci: 'g1f3', san: 'Nf3', white: 6200, draws: 1400, black: 4400, averageRating: 1900 },
        { uci: 'b1c3', san: 'Nc3', white: 1700, draws: 400, black: 1400, averageRating: 1880 },
        { uci: 'c2c3', san: 'c3', white: 1100, draws: 300, black: 1100, averageRating: 1870 },
        { uci: 'd2d4', san: 'd4', white: 900, draws: 200, black: 900, averageRating: 1860 },
      ],
    }
  }

  let chess: Chess
  try {
    chess = new Chess(fen)
  } catch {
    chess = new Chess(STANDARD_START_FEN)
  }

  const legalMoves = chess.moves({ verbose: true }).slice(0, 4)
  const gameCounts = [6400, 2200, 1200, 250]
  let totalWhite = 0
  let totalDraws = 0
  let totalBlack = 0

  const moves: LichessExplorerMove[] = legalMoves.map((move, index) => {
    const total = gameCounts[index] ?? 20
    const white = Math.round(total * 0.56)
    const draws = Math.round(total * 0.14)
    const black = Math.max(0, total - white - draws)
    totalWhite += white
    totalDraws += draws
    totalBlack += black
    return {
      uci: `${move.from}${move.to}${move.promotion ?? ''}`,
      san: move.san,
      white,
      draws,
      black,
      averageRating: 1850,
      evalCp: 20 - index * 8,
      // The generic mock offers the first legal moves (a3, b4, ...), which real Stockfish would
      // reject at the soundness gate. Complete precomputed engine data keeps this crawl
      // deterministic: the app's evaluator skips Stockfish for moves that already carry it.
      evalLossCp: index * 5,
      multiPvEvalsCp: [-(20 - index * 8), -(20 - index * 8) - 60, -(20 - index * 8) - 110],
    }
  })

  return {
    white: totalWhite,
    draws: totalDraws,
    black: totalBlack,
    moves,
  }
}

async function mockLichessExplorer(page: Page): Promise<{ getRequestCount: () => number }> {
  let requests = 0
  const fulfillExplorer = async (route: Route) => {
    requests += 1
    const url = new URL(route.request().url())
    const body = buildMockExplorerResponse(url.searchParams.get('fen'))
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    })
  }

  await page.route('https://explorer.lichess.ovh/lichess*', fulfillExplorer)
  await page.route('https://explorer.lichess.ovh/masters*', fulfillExplorer)
  return { getRequestCount: () => requests }
}

async function mockSyncApi(page: Page): Promise<{
  getPostPayloads: () => SyncPayload[]
}> {
  const postPayloads: SyncPayload[] = []
  let serverState: SyncPayload = { repertoires: [], syncedAt: Date.now() }

  await page.route('**/api/sync*', async (route) => {
    const req = route.request()
    if (req.method() === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...serverState, syncedAt: Date.now() }),
      })
      return
    }

    if (req.method() === 'POST') {
      const incoming = req.postDataJSON() as SyncPayload
      postPayloads.push(incoming)
      serverState = {
        repertoires: incoming.repertoires ?? [],
        syncedAt: Date.now(),
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(serverState),
      })
      return
    }

    await route.fallback()
  })

  return {
    getPostPayloads: () => postPayloads,
  }
}

function getBoardWrapper(page: Page): Locator {
  return page.getByTestId('board-wrapper').or(page.locator('section[aria-label="Board"] > div').first())
}

function getChessgroundHost(page: Page): Locator {
  return page.getByTestId('chessground-host').or(page.locator('.cg-wrap').first())
}

function getRepertoireSelector(page: Page): Locator {
  return page
    .getByRole('combobox', { name: /repertoire/i })
    .or(page.getByTestId('repertoire-selector'))
    .or(page.getByRole('tablist', { name: /repertoire/i }))
    .first()
}

async function assertInteractiveBoard(page: Page): Promise<void> {
  const cgBoard = page.locator('cg-board').first()
  await expect(cgBoard).toBeVisible()

  const box = await cgBoard.boundingBox()
  expect(box).not.toBeNull()
  expect(box!.width).toBeGreaterThan(200)
  expect(box!.height).toBeGreaterThan(200)

  const viewport = page.viewportSize()
  if (viewport) {
    expect(box!.width).toBeLessThanOrEqual(viewport.width)
  }

  await expect.poll(async () => page.locator('cg-board piece').count()).toBeGreaterThan(0)
}

async function listSelectorTexts(selector: Locator): Promise<string[]> {
  const tag = await selector.evaluate((el) => el.tagName.toUpperCase())
  if (tag === 'SELECT') {
    return selector.locator('option').allInnerTexts()
  }
  const childText = await selector.innerText()
  return childText ? [childText] : []
}

async function verifySeededRepertoiresAndSwitch(page: Page, targetName: string): Promise<void> {
  const selector = getRepertoireSelector(page)
  await expect(selector).toBeVisible()

  const tag = await selector.evaluate((el) => el.tagName.toUpperCase())
  if (tag === 'SELECT') {
    const optionTexts = await selector.locator('option').allInnerTexts()
    for (const name of SEEDED_REPERTOIRES) {
      expect(optionTexts.some((txt) => new RegExp(escapeRegex(name), 'i').test(txt))).toBe(true)
    }
    const targetOption = optionTexts.find((txt) => new RegExp(escapeRegex(targetName), 'i').test(txt))
    expect(targetOption).toBeDefined()
    await selector.selectOption({ label: targetOption! })
    return
  }

  // Non-native selector (tabs, button group, or custom dropdown trigger)
  const triggerRole = await selector.getAttribute('role')
  if (triggerRole === 'combobox' || tag === 'BUTTON') {
    const expanded = await selector.getAttribute('aria-expanded')
    if (expanded === 'false') {
      await selector.click()
    }
  }

  for (const name of SEEDED_REPERTOIRES) {
    const item = page
      .getByRole('option', { name: new RegExp(escapeRegex(name), 'i') })
      .or(page.getByRole('tab', { name: new RegExp(escapeRegex(name), 'i') }))
      .or(page.getByRole('button', { name: new RegExp(escapeRegex(name), 'i') }))
      .or(page.getByText(new RegExp(escapeRegex(name), 'i')))
      .first()
    await expect(item).toBeVisible()
  }

  const targetItem = page
    .getByRole('option', { name: new RegExp(escapeRegex(targetName), 'i') })
    .or(page.getByRole('tab', { name: new RegExp(escapeRegex(targetName), 'i') }))
    .or(page.getByRole('button', { name: new RegExp(escapeRegex(targetName), 'i') }))
    .first()
  await targetItem.click()
  const texts = await listSelectorTexts(selector)
  expect(texts.join(' ').length).toBeGreaterThan(0)
}

async function tapOrClickAt(page: Page, point: { x: number; y: number }): Promise<void> {
  await page.mouse.click(point.x, point.y)
}

async function squareScreenCenter(
  cgBoard: Locator,
  square: string,
  orientation: 'white' | 'black',
): Promise<{ x: number; y: number }> {
  const box = await cgBoard.boundingBox()
  if (!box) throw new Error('cg-board bounding box unavailable')
  const file = square.charCodeAt(0) - 97
  const rank = Number(square[1]) - 1
  const col = orientation === 'white' ? file : 7 - file
  const row = orientation === 'white' ? 7 - rank : rank
  const cell = box.width / 8
  return {
    x: box.x + (col + 0.5) * cell,
    y: box.y + (row + 0.5) * cell,
  }
}

async function playLegalNonHintMove(
  page: Page,
  hintOriginSquare: string | null,
): Promise<boolean> {
  // Wait out the opponent's animated lead-in move: the board only accepts input once it has landed.
  await expect(page.getByTestId('board-wrapper').first()).toHaveAttribute('data-interactive', 'true')
  const cgBoard = page.locator('cg-board').first()
  await cgBoard.scrollIntoViewIfNeeded()
  const wrapClass = (await page.locator('.cg-wrap').first().getAttribute('class')) ?? ''
  const orientation: 'white' | 'black' = wrapClass.includes('orientation-black') ? 'black' : 'white'

  const allCandidateMoves: ReadonlyArray<readonly [string, string]> = [
    ['a2', 'a3'],
    ['h2', 'h3'],
    ['b2', 'b3'],
    ['g2', 'g3'],
    ['c2', 'c3'],
    ['d2', 'd3'],
    ['f2', 'f3'],
    ['e2', 'e3'],
    ['b1', 'a3'],
    ['g1', 'h3'],
    ['a7', 'a6'],
    ['h7', 'h6'],
    ['b7', 'b6'],
    ['g7', 'g6'],
    ['c7', 'c6'],
    ['d7', 'd6'],
    ['f7', 'f6'],
    ['e7', 'e6'],
    ['b8', 'a6'],
    ['g8', 'h6'],
  ]
  const candidateMoves = allCandidateMoves.filter(([sq]) => sq !== hintOriginSquare)

  const selectedSquare = page.locator('cg-board square.selected')
  const destSquares = page.locator('cg-board square.move-dest')
  for (const [orig, fallbackDest] of candidateMoves) {
    const origPoint = await squareScreenCenter(cgBoard, orig, orientation)
    await tapOrClickAt(page, origPoint)

    // In Zero-Hint Drill Mode legal-move dots are hidden by design, so verify piece selection instead.
    const isSelected = await selectedSquare
      .first()
      .waitFor({ state: 'attached', timeout: 500 })
      .then(() => true)
      .catch(() => false)
    if (!isSelected) {
      continue
    }

    const destCount = await destSquares.count()
    if (destCount > 0) {
      const destBox = await destSquares.first().boundingBox()
      if (destBox) {
        await tapOrClickAt(page, {
          x: destBox.x + destBox.width / 2,
          y: destBox.y + destBox.height / 2,
        })
        return true
      }
    }

    const destPoint = await squareScreenCenter(cgBoard, fallbackDest, orientation)
    await tapOrClickAt(page, destPoint)
    const clearedSelection = await selectedSquare
      .first()
      .waitFor({ state: 'detached', timeout: 500 })
      .then(() => true)
      .catch(() => false)
    if (clearedSelection) {
      return true
    }
  }

  return false
}

async function openVariationTreeView(page: Page): Promise<Locator> {
  const treeContainer = page
    .getByTestId('variation-tree')
    .or(page.getByRole('region', { name: /variation tree/i }))
    .or(page.getByRole('tree'))
    .first()

  if (!(await treeContainer.isVisible())) {
    const treeTrigger = page
      .getByRole('tab', { name: /variation tree|tree|pgn/i })
      .or(page.getByRole('button', { name: /variation tree|tree|pgn/i }))
      .or(page.getByTestId('variation-tree-tab'))
      .or(page.getByTestId('tree-view-btn'))
      .or(page.getByTestId('mobile-nav-tree'))
      .filter({ visible: true })
      .first()
    await expect(treeTrigger).toBeVisible()
    await treeTrigger.click()
  }

  await expect(treeContainer).toBeVisible()
  return treeContainer
}

async function openAutoBuilderModal(page: Page): Promise<Locator> {
  const trigger = page
    .getByRole('button', { name: /auto-build|venom.*builder|lichess.*builder|builder/i })
    .or(page.getByTestId('auto-builder-btn'))
    .first()
  await expect(trigger).toBeVisible()
  await trigger.click()

  const modal = page
    .getByTestId('auto-builder-modal')
    .or(page.getByRole('dialog', { name: /lichess auto-builder|auto-build|venom/i }))
    .first()
  await expect(modal).toBeVisible()
  return modal
}

test.describe('VenomRep E2E Suite', () => {
  test('a) First-Boot Seed & Repertoire Switching loads 4 repertoires and interactive chessground board', async ({ page }) => {
    await page.goto('/')

    await assertInteractiveBoard(page)
    await expect(getChessgroundHost(page)).toBeVisible()

    await verifySeededRepertoiresAndSwitch(page, 'Scotch Gambit')
    await assertInteractiveBoard(page)

    const activeHeading = page.getByRole('heading', { name: /Scotch Gambit/i }).first()
    if ((await activeHeading.count()) > 0) {
      await expect(activeHeading).toBeVisible()
    }

    await verifySeededRepertoiresAndSwitch(page, "King's Indian Defense")
    await assertInteractiveBoard(page)
  })

  test('b) Drill Arena & 2nd-Chance Flow verifies action bar, touch-scroll lock, Hint, Flip, and diff drawer', async ({
    page,
  }) => {
    await page.goto('/')
    await assertInteractiveBoard(page)

    // Verify touch-scroll lock on the board container
    const boardWrapper = getBoardWrapper(page)
    await expect(boardWrapper).toBeVisible()
    await expect(boardWrapper).toHaveCSS('touch-action', 'none')

    // Verify ActionBar buttons
    const actionBar = page.getByTestId('action-bar').or(page.getByRole('navigation', { name: 'Drill actions' }))
    await expect(actionBar).toBeVisible()

    const hintBtn = page.getByRole('button', { name: 'Hint' })
    const whyBtn = page.getByRole('button', { name: 'Why Was My Move Bad?' })
    const sandboxBtn = page.getByRole('button', { name: 'Sandbox Mode' })
    const flipBtn = page.getByRole('button', { name: 'Flip' })
    const nextBtn = page.getByRole('button', { name: 'Next' })

    await expect(hintBtn).toBeVisible()
    await expect(hintBtn).toBeEnabled()
    await expect(whyBtn).toBeVisible()
    await expect(whyBtn).toBeDisabled()
    await expect(sandboxBtn).toBeVisible()
    await expect(flipBtn).toBeVisible()
    await expect(nextBtn).toBeVisible()
    await expect(nextBtn).toBeDisabled()

    // Verify Flip toggles board orientation
    const cgWrap = page.locator('.cg-wrap').first()
    const beforeFlip = (await cgWrap.getAttribute('class')) ?? ''
    await flipBtn.click()
    const afterFlip = (await cgWrap.getAttribute('class')) ?? ''
    expect(afterFlip).not.toEqual(beforeFlip)
    await flipBtn.click()

    // Trigger 2nd-chance hint protocol via Hint button
    await hintBtn.click()
    const statusTitle = page.getByTestId('status-title').or(page.getByRole('status')).first()
    await expect(statusTitle).toContainText(/not quite|one more try/i)
    await expect(hintBtn).toBeDisabled()

    const hintHighlight = page.getByTestId('highlight-hint')
    await expect(hintHighlight).toBeVisible()
    const hintSquare = await hintHighlight.getAttribute('data-square')
    expect(hintSquare).toMatch(/^[a-h][1-8]$/)

    // Play a wrong move on attempt 2 -> full-miss -> enables "Why Was My Move Bad?" diff drawer
    const moved = await playLegalNonHintMove(page, hintSquare)
    expect(moved).toBe(true)

    await expect(statusTitle).toContainText(/missed|green move/i)
    await expect(whyBtn).toBeEnabled()

    await whyBtn.click()
    const diffDrawer = page
      .getByTestId('move-diff-drawer')
      .or(page.getByRole('dialog', { name: /why was my move bad/i }))
    await expect(diffDrawer).toHaveAttribute('aria-hidden', 'false')
    await expect(diffDrawer).toContainText(/why was my move bad/i)

    const closeBtn = diffDrawer.getByRole('button', { name: 'Close' })
    await closeBtn.click()
    await expect(diffDrawer).toHaveAttribute('aria-hidden', 'true')
  })

  test('c) DAG Variation Tree & PGN Import/Export renders nodes, transposition badges, and imports a variation', async ({
    page,
  }) => {
    await page.goto('/')
    await assertInteractiveBoard(page)

    const treeContainer = await openVariationTreeView(page)

    // Verify DAG nodes render
    const treeNodes = treeContainer
      .locator('[data-testid^="tree-node-"]')
      .or(treeContainer.getByTestId('tree-node'))
      .or(treeContainer.getByRole('treeitem'))
    await expect.poll(async () => treeNodes.count()).toBeGreaterThan(0)

    // Verify transposition badge(s) render
    const transpositionBadge = treeContainer
      .getByTestId('transposition-badge')
      .or(treeContainer.getByLabel(/transpos/i))
      .or(treeContainer.getByText(/transposition/i))
    await expect(transpositionBadge.first()).toBeVisible()

    // Open PGN Import / Export panel if collapsed
    const pgnPanel = treeContainer
      .getByTestId('pgn-panel')
      .or(treeContainer.getByRole('region', { name: /pgn import and export/i }))
      .first()
    if (!(await pgnPanel.isVisible())) {
      const pgnToggleBtn = treeContainer
        .getByRole('button', { name: /pgn import\s*\/\s*export|export.*pgn|import.*pgn/i })
        .or(page.getByTestId('toggle-pgn-panel'))
        .first()
      await expect(pgnToggleBtn).toBeVisible()
      await pgnToggleBtn.click()
    }

    // Verify Exported PGN text renders
    const exportOutput = page
      .getByRole('textbox', { name: /exported pgn/i })
      .or(page.getByTestId('pgn-export-output'))
      .first()
    if ((await exportOutput.count()) > 0 && (await exportOutput.isVisible())) {
      await expect(exportOutput).toHaveValue(/1\./)
    }

    // Fill PGN variation and import/merge
    const pgnInput = page
      .getByRole('textbox', { name: /import pgn input/i })
      .or(page.getByTestId('pgn-import-input'))
      .or(page.getByPlaceholder(/paste pgn|1\. e4/i))
      .first()
    await expect(pgnInput).toBeVisible()
    await pgnInput.fill(SAMPLE_IMPORT_PGN)

    const submitImportBtn = page
      .getByTestId('confirm-pgn-import')
      .or(page.getByRole('button', { name: /^(merge pgn|import pgn|import|compile|add variation|save)$/i }))
      .last()
    await expect(submitImportBtn).toBeEnabled()
    await submitImportBtn.click()

    await expect(treeContainer.getByText(/Ng5|Fried Liver|E2E Italian Variation/i).first()).toBeVisible()
  })

  test('d) Venom Auto-Builder & 1-Click Sync mocks Lichess Explorer and verifies POST /api/sync round-trip', async ({
    page,
  }) => {
    const lichessMock = await mockLichessExplorer(page)
    const syncMock = await mockSyncApi(page)

    await page.goto('/')
    await assertInteractiveBoard(page)

    // Open Venom Auto-Builder modal & verify candidate rendering from mocked Lichess Explorer
    const modal = await openAutoBuilderModal(page)

    const runBuilderBtn = modal
      .getByTestId('auto-builder-run')
      .or(modal.getByRole('button', { name: /start cyborg mode|auto-crawl repertoire/i }))
      .first()
    if ((await runBuilderBtn.count()) > 0 && (await runBuilderBtn.isVisible())) {
      await runBuilderBtn.click()
    }

    await expect.poll(() => lichessMock.getRequestCount()).toBeGreaterThan(0)

    const candidateRow = modal
      .locator('[data-testid^="cyborg-candidate-"]')
      .or(modal.getByTestId('candidate-move'))
      .first()
    await expect(candidateRow).toBeVisible()

    // Dismiss modal before triggering Sync in the main shell (if modal overlays the header)
    const closeModalBtn = modal
      .getByRole('button', { name: /close auto-builder/i })
      .or(modal.getByRole('button', { name: /close|done/i }))
      .first()
    if ((await closeModalBtn.count()) > 0 && (await closeModalBtn.isVisible())) {
      await closeModalBtn.click()
    } else {
      await page.keyboard.press('Escape')
    }

    // Trigger 1-Click Sync and assert POST /api/sync payload round-trip
    const syncBtn = page
      .getByRole('button', { name: /sync/i })
      .or(page.getByTestId('sync-btn'))
      .first()
    await expect(syncBtn).toBeVisible()

    const syncResponsePromise = page.waitForResponse(
      (res) => res.url().includes('/api/sync') && res.request().method() === 'POST',
    )
    await syncBtn.click()

    const syncResponse = await syncResponsePromise
    expect(syncResponse.status()).toBe(200)

    const payloads = syncMock.getPostPayloads()
    expect(payloads.length).toBeGreaterThan(0)
    const latestPayload = payloads[payloads.length - 1]!
    expect(Array.isArray(latestPayload.repertoires)).toBe(true)
    expect(latestPayload.repertoires.length).toBeGreaterThan(0)

    const firstRep = latestPayload.repertoires[0]!
    expect(typeof firstRep.id).toBe('string')
    expect(typeof firstRep.name).toBe('string')
    expect(['w', 'b']).toContain(firstRep.color)
    expect(typeof firstRep.rootFen).toBe('string')
    expect(typeof firstRep.nodes).toBe('object')
    expect(typeof firstRep.updatedAt).toBe('number')

    const responseJson = (await syncResponse.json()) as SyncPayload
    expect(Array.isArray(responseJson.repertoires)).toBe(true)
    expect(typeof responseJson.syncedAt).toBe('number')
  })

  test('e) PersonalBookStudio mocks Chess.com archive stream, renders RepertoireInsightTask leak card, and injects into active repertoire', async ({
    page,
  }) => {
    // The leak scan runs real Stockfish (WASM) per candidate; allow for a cold dev server.
    test.setTimeout(90_000)
    await mockLichessExplorer(page)
    const syncMock = await mockSyncApi(page)

    await page.route('https://api.chess.com/pub/player/*/games/archives', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          archives: ['https://api.chess.com/pub/player/hikaru/games/2025/09'],
        }),
      })
    })

    await page.route('https://api.chess.com/pub/player/*/games/2025/09', async (route) => {
      const games = Array.from({ length: 6 }, (_, i) => ({
        url: `https://www.chess.com/game/live/${1000 + i}`,
        pgn: `[Event "Live Chess"]\n[White "Hikaru"]\n[Black "Opponent${i}"]\n[Result "${i === 0 ? '1-0' : '0-1'}"]\n\n1. e4 c5 2. c3 Nf6 ${i === 0 ? '1-0' : '0-1'}`,
        time_control: '180',
        end_time: 1726000000 + i * 600,
        rated: true,
        time_class: 'blitz',
        rules: 'chess',
        white: {
          username: 'Hikaru',
          rating: 2150,
          result: i === 0 ? 'win' : 'checkmated',
        },
        black: {
          username: `Opponent${i}`,
          rating: 2150,
          result: i === 0 ? 'checkmated' : 'win',
        },
      }))

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ games }),
      })
    })

    await page.goto('/')
    await assertInteractiveBoard(page)

    // Navigate to "My Games & Leaks" on Desktop or Mobile
    const desktopTab = page.getByTestId('my-games-leaks-tab')
    const mobileTab = page.getByTestId('mobile-personal-tab')
    if (await desktopTab.isVisible().catch(() => false)) {
      await desktopTab.click()
    } else {
      await mobileTab.click()
    }

    await expect(page.getByTestId('personal-book-studio')).toBeVisible()

    // Enter Chess.com username and stream history
    const usernameInput = page.getByTestId('chesscom-username-input')
    await usernameInput.fill('Hikaru')
    // Indexing runs in a real Web Worker (pgnIndexer.worker.ts), not on the main thread.
    const indexerWorkerRequest = page.waitForRequest((req) => req.url().includes('pgnIndexer.worker'))
    await page.getByTestId('stream-history-btn').click()
    await indexerWorkerRequest

    // Wait for a RepertoireInsightTask leak card to render
    const firstTaskCard = page.getByTestId('insight-task-card').first()
    await expect(firstTaskCard).toBeVisible({ timeout: 60_000 })

    // Click "1-Click Inject into Repertoire & Drill Now"
    const injectBtn = firstTaskCard.getByTestId('inject-drill-btn')
    await expect(injectBtn).toBeVisible()
    await injectBtn.click()

    // Verify we return to the Drill workspace and the injected line is persisted in the active repertoire
    await expect(page.getByTestId('personal-book-studio')).toBeHidden({ timeout: 15_000 })

    // Trigger 1-Click Sync to inspect the updated active repertoire & personalBooks payload
    const syncBtn = page.getByTestId('sync-btn').first()
    const syncResponsePromise = page.waitForResponse(
      (res) => res.url().includes('/api/sync') && res.request().method() === 'POST',
    )
    await syncBtn.click()
    const syncResponse = await syncResponsePromise
    expect(syncResponse.status()).toBe(200)

    const payloads = syncMock.getPostPayloads()
    expect(payloads.length).toBeGreaterThan(0)
    const latestPayload = payloads[payloads.length - 1]!
    const whiteRep = latestPayload.repertoires.find((r) => r.color === 'w')!
    expect(whiteRep).toBeDefined()
    expect(Object.keys(whiteRep.nodes).length).toBeGreaterThan(1)
    expect(Array.isArray(latestPayload.personalBooks)).toBe(true)
    expect(latestPayload.personalBooks!.length).toBeGreaterThan(0)
  })
})
