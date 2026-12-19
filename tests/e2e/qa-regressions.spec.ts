/** Findings of the live QA pass (E2E_BUGS.md) that only a real browser can show. */
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { builderButton, revealTree, routeExplorer } from './helpers'

const EXPLORER = {
  white: 9000, draws: 1000, black: 8000,
  moves: [
    { uci: 'e2e4', san: 'e4', white: 5000, draws: 1000, black: 4000 },
    { uci: 'g1f3', san: 'Nf3', white: 3000, draws: 500, black: 2000 },
    { uci: 'b8c6', san: 'Nc6', white: 9000, draws: 1000, black: 8000 },
  ],
}

/** Controls on screen that are smaller than 44 x 44 px (P2-1). A checkbox counts with its label. */
async function tooSmall(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const found: string[] = []
    for (const el of document.querySelectorAll<HTMLElement>('button, select, input, textarea, a[href], [role="button"]')) {
      if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || el.closest('.sr-only')) continue
      const type = (el as HTMLInputElement).type
      const target = ['checkbox', 'radio', 'file'].includes(type) ? (el.closest('label') ?? el) : el
      const { width, height } = target.getBoundingClientRect()
      if (width < 43.5 || height < 43.5) {
        found.push(`${el.dataset.testid ?? el.getAttribute('aria-label') ?? el.textContent} ${Math.round(width)}x${Math.round(height)}`)
      }
    }
    if (document.documentElement.scrollWidth > innerWidth + 1) found.push('page scrolls sideways')
    return found
  })
}

test('P2-1: every control on a phone is big enough to tap', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-s22-ultra', 'phone layout')
  test.setTimeout(60_000)
  await page.setViewportSize({ width: 390, height: 844 })
  await routeExplorer(page, () => EXPLORER)
  await page.goto('/')
  await page.getByTestId('board-wrapper').first().waitFor()
  const check = async (view: string) => expect(await tooSmall(page), view).toEqual([])

  await check('drill')
  await page.getByRole('button', { name: 'Sandbox Mode' }).click()
  await page.getByTestId('multipv-line-3').waitFor({ timeout: 30_000 })
  await check('sandbox')
  await page.getByTestId('variation-tree-tab').click()
  await check('tree')
  await page.getByRole('button', { name: 'PGN Import / Export' }).click()
  await page.getByTestId('tree-mode-study').click()
  await check('study notation and PGN')
  await page.getByTestId('manage-repertoires-btn').click()
  await check('manager')
  await page.keyboard.press('Escape')
  await page.getByTestId('backup-settings-btn').click()
  await check('settings')
  await page.keyboard.press('Escape')
  await page.getByTestId('mobile-progress-tab').click()
  await check('progress')
  await page.getByTestId('mobile-personal-tab').click()
  await page.getByTestId('explorer-row-e2e4').waitFor()
  await check('my games')
  await page.getByTestId('study-import-btn').click()
  await page.getByTestId('study-source-step').waitFor()
  await check('study import')
  await page.keyboard.press('Escape')
  await builderButton(page).click()
  await page.getByTestId('auto-builder-modal').waitFor()
  await check('builder')
})

test('P2-6: panels opened from the sticky header are on screen, also far down the page', async ({ page }) => {
  await page.goto('/')
  await revealTreeOnPhone(page)
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  for (const [button, panel] of [
    ['manage-repertoires-btn', 'repertoire-manager'],
    ['backup-settings-btn', 'backup-settings-panel'],
  ] as const) {
    await page.getByTestId(button).click()
    await expect(page.getByTestId(panel).getByRole('heading').first()).toBeInViewport()
    const [heading, header] = await Promise.all([
      page.getByTestId(panel).getByRole('heading').first().boundingBox(),
      page.locator('header').first().boundingBox(),
    ])
    expect(heading!.y).toBeGreaterThanOrEqual(header!.y + header!.height - 1) // not under the header
    await page.keyboard.press('Escape')
    await expect(page.getByTestId(panel)).toHaveCount(0)
  }
})

async function revealTreeOnPhone(page: Page) {
  const tab = page.getByTestId('variation-tree-tab')
  await page.getByTestId('board-wrapper').first().waitFor()
  if (await tab.isVisible()) await tab.click()
  await revealTree(page)
}

test('P2-2: the PGN panel stacks in the narrow sidebar', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chromium', 'desktop sidebar')
  await page.goto('/')
  await page.getByTestId('tree-view-btn').click() // P2-4: this button opens it
  const panel = page.getByTestId('pgn-panel')
  const [out, into, box] = await Promise.all([
    panel.getByLabel('Exported PGN').boundingBox(),
    panel.getByLabel('Import PGN Input').boundingBox(),
    panel.boundingBox(),
  ])
  expect(into!.y).toBeGreaterThan(out!.y + out!.height)
  expect(out!.width).toBeGreaterThan(box!.width * 0.85)
})

test('P0-3: explorer requests go through the backend', async ({ page }) => {
  const urls: string[] = []
  await page.route(/\/api\/lichess\/explorer\/|explorer\.lichess\.ovh\//, async (route) => {
    urls.push(route.request().url())
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(EXPLORER) })
  })
  await page.goto('/')
  await page.getByTestId('my-games-leaks-tab').or(page.getByTestId('mobile-personal-tab')).filter({ visible: true }).click()
  await expect(page.getByTestId('explorer-row-e2e4')).toContainText('10,000 games')
  await page.getByTestId('compare-db-masters').click()
  await expect.poll(() => urls.length).toBe(2)
  expect(urls.map((u) => new URL(u).pathname)).toEqual(['/api/lichess/explorer/lichess', '/api/lichess/explorer/masters'])
})

test('P0-1: a 30 MB backup downloads without freezing the page', async ({ page }) => {
  test.setTimeout(60_000)
  await page.goto('/')
  await page.getByTestId('backup-settings-btn').waitFor()
  await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('VenomRepDB')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const nodes: Record<string, unknown> = {}
    for (let i = 0; i < 45_000; i += 1) {
      const move = { uci: 'e2e4', san: 'e4', nextFen: `${i}`.padEnd(60, 'x'), games: 1, wins: 1, draws: 0, losses: 0, lastPlayedMs: 1, avgOpponentRating: 2000 }
      nodes[`${i}`.padEnd(60, 'y')] = { fen: `${i}`.padEnd(60, 'y'), turn: 'w', totalGames: 1, wins: 1, draws: 0, losses: 0, playerMoves: { e2e4: move }, opponentMoves: { e7e5: move } }
    }
    const transaction = database.transaction('personalBooks', 'readwrite')
    transaction.objectStore('personalBooks').put({ id: 'big', username: 'Big', platform: 'chesscom', color: 'w', totalGamesIndexed: 9000, sealedArchiveMonths: [], lastSyncedTimestampMs: 1, nodes })
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
    })
    database.close()
  })
  await page.getByTestId('backup-settings-btn').click()
  await page.evaluate(() => {
    const state = { longest: 0, last: performance.now() }
    Object.assign(window, { frames: state })
    const tick = (now: number) => {
      state.longest = Math.max(state.longest, now - state.last)
      state.last = now
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download .json' }).click()
  await download
  await expect(page.getByTestId('backup-status')).toContainText(/Downloaded .*\(\d\d\.\d MB\)/)
  await expect(page.getByLabel('Backup JSON')).toHaveValue('')
  // Creating this text on the main thread takes several hundred milliseconds in one go.
  expect(await page.evaluate(() => (window as unknown as { frames: { longest: number } }).frames.longest)).toBeLessThan(300)
})

test('P2-7: after picking a repertoire, the arrow keys belong to the board', async ({ page }) => {
  await page.goto('/')
  const select = page.getByTestId('repertoire-selector')
  await select.focus()
  await select.selectOption({ index: 1 })
  const chosen = await select.inputValue()
  await expect(select).not.toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await expect(select).toHaveValue(chosen)
})

test('P2-7: phones show Builder and Sync once, and the whole locked trunk', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-s22-ultra', 'phone layout')
  await page.setViewportSize({ width: 390, height: 844 })
  await routeExplorer(page, () => EXPLORER)
  await page.goto('/')
  await expect(page.getByTestId('mobile-builder-tab')).toBeVisible()
  await expect(page.getByTestId('mobile-sync-tab')).toBeVisible()
  await expect(page.getByTestId('auto-builder-btn')).toBeHidden()
  await expect(page.getByTestId('sync-btn')).toBeHidden()

  await builderButton(page).click()
  const modal = page.getByTestId('auto-builder-modal')
  const badge = page.getByTestId('locked-trunk-badge') // of the Smith-Morra seed repertoire
  await expect(badge).toContainText('Nxc3')
  const [inner, box] = await Promise.all([badge.locator('span').boundingBox(), modal.boundingBox()])
  expect(inner!.x + inner!.width).toBeLessThanOrEqual(box!.x + box!.width)
  expect(await badge.locator('span').evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && getComputedStyle(el).textOverflow !== 'ellipsis')).toBe(true)
})
