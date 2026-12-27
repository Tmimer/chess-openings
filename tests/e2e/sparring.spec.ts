import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { blockNetwork, mockChessComGames, mockEngine, openSparring, playOnBoard } from './sparringMocks'

const moves = (page: Page) => page.getByTestId('sparring-moves')
const status = (page: Page) => page.getByTestId('sparring-status')

/** Nothing sticks out of the screen, and on a phone every button is big enough to tap. */
async function expectTidy(page: Page, phone: boolean): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
  if (!phone) return
  const small = await page.getByTestId('sparring').evaluate((root) =>
    [...root.querySelectorAll('button')]
      .map((b) => ({ name: b.textContent || b.getAttribute('aria-label'), box: b.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 0 && (box.width < 43.5 || box.height < 43.5))
      .map(({ name }) => name),
  )
  expect(small).toEqual([])
}

test('a sparring game against a player: their openings, a promotion, a takeback, a reload and the review', async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000)
  const phone = testInfo.project.name === 'mobile-s22-ultra'
  if (phone) await page.setViewportSize({ width: 390, height: 844 })
  await blockNetwork(page)
  await mockChessComGames(page, 'rival', [
    ['1. e4 d5 2. exd5 c6 3. dxc6 Nf6 4. cxb7 Nbd7', 12],
    ['1. d4 d5', 5],
  ])
  const line = 'e4 d5 exd5 c6 dxc6 Nf6 cxb7 Nbd7'
  await mockEngine(page, [
    { after: `${line} bxa8=Q`, best: 'h6' },
    { after: `${line} bxa8=R`, best: 'g6', cp: 250 },
    { after: line, best: 'bxa8=Q' },
  ])
  await page.goto('/')
  await openSparring(page, 'rival')

  await expect(page.getByText('17 games by rival as Black')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Club' })).toHaveAttribute('aria-pressed', 'true')
  await expectTidy(page, phone)
  await page.getByRole('button', { name: 'Start the game' }).click()

  // Tapped and dragged moves; the bot answers from the downloaded games.
  await playOnBoard(page, 'e2e4', 'tap')
  await expect(status(page)).toContainText('rival played 1... d5')
  await expect(status(page)).toContainText('Played in 12 of 12 games.')
  await expect(page.getByTestId('sparring-book-badge')).toHaveText('In book')
  await playOnBoard(page, 'e4d5', 'drag')
  await expect(status(page)).toContainText('rival played 2... c6')
  await playOnBoard(page, 'd5c6', 'tap')
  await expect(status(page)).toContainText('rival played 3... Nf6')
  await playOnBoard(page, 'c6b7', 'drag')
  await expect(status(page)).toContainText('rival played 4... Nbd7')
  await expectTidy(page, phone)

  // A promotion, and the end of their games.
  await playOnBoard(page, 'b7a8')
  await expect(page.getByRole('dialog', { name: 'Choose promotion piece' })).toBeVisible()
  await expectTidy(page, phone)
  await page.getByRole('button', { name: 'Promote to queen' }).click()
  await expect(moves(page)).toContainText('5. bxa8=Q')
  await expect(status(page)).toContainText("You have left rival's games.")
  await expect(status(page)).toContainText('rival played 5... h6')
  await expect(page.getByTestId('sparring-book-badge')).toHaveText('Out of book')

  await page.getByRole('button', { name: 'Take back' }).click()
  await expect(moves(page)).not.toContainText('bxa8')
  await playOnBoard(page, 'b7a8')
  await page.getByRole('button', { name: 'Promote to rook' }).click()
  await expect(status(page)).toContainText('rival played 5... g6')

  // Another tab and a reload: the game is still there.
  await page.locator('[data-testid="progress-tab"], [data-testid="mobile-progress-tab"]').filter({ visible: true }).click()
  await expect(page.getByTestId('sparring')).toBeHidden()
  const tab = page.locator('[data-testid="my-games-leaks-tab"], [data-testid="mobile-personal-tab"]').filter({ visible: true })
  await tab.click()
  await expect(moves(page)).toContainText('5. bxa8=R')
  await page.reload()
  await tab.click()
  await expect(status(page)).toContainText('rival played 5... g6')
  await playOnBoard(page, 'h2h3')
  await expect(moves(page)).toContainText('6. h3')

  await page.getByRole('button', { name: 'Stop and review' }).click()
  await expect(page.getByTestId('review-book-end')).toContainText('They ended after your 5. bxa8=R.')
  const mistake = page.getByTestId('review-mistake')
  await expect(mistake).toContainText('5. bxa8=R lost 2.5 pawns. Better was 5. bxa8=Q.', { timeout: 30_000 })
  await mistake.getByRole('button', { name: 'Show on board' }).click()
  await expect(page.getByTestId('sparring').locator('.cg-shapes line')).toHaveCount(2)
  await expectTidy(page, phone)

  await mistake.getByRole('button', { name: 'Try again from here' }).click()
  await expect(moves(page)).not.toContainText('bxa8')
  await playOnBoard(page, 'b7a8')
  await page.getByRole('button', { name: 'Promote to queen' }).click()
  await expect(status(page)).toContainText('rival played 5... h6')
})

test('a resigned sparring game: the better move goes into the repertoire', async ({ page }) => {
  test.setTimeout(60_000)
  await blockNetwork(page)
  await mockChessComGames(page, 'rival', [['1. e4 a5 2. a4 h5', 6]])
  // My 2. a4 loses three pawns; 2. d4 was better.
  await mockEngine(page, [
    { after: 'e4 a5', best: 'd4' },
    { after: 'e4 a5 a4', cp: 300 },
  ])
  await page.goto('/')
  await openSparring(page, 'rival')
  await page.getByRole('button', { name: 'Black' }).click()
  await expect(page.getByText('No downloaded games by rival as White')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Start the game' })).toBeDisabled()
  await page.getByRole('button', { name: 'White' }).click()
  await page.getByLabel(/Their usual moves only/).check()
  await page.getByRole('button', { name: 'Start the game' }).click()

  await playOnBoard(page, 'e2e4')
  await expect(status(page)).toContainText('rival played 1... a5')
  await playOnBoard(page, 'a2a4')
  await expect(status(page)).toContainText('rival played 2... h5')
  await page.getByRole('button', { name: 'Resign' }).click()
  await page.getByRole('button', { name: 'Yes, resign' }).click()
  await expect(page.getByTestId('sparring-result')).toHaveText('You resigned. rival wins.')
  await expect(page.getByTestId('review-book-end')).toContainText('the whole way')

  await page.getByRole('button', { name: 'Add 2. d4 to my repertoire' }).click()
  await expect(page.getByText('Added to your repertoire against rival')).toBeVisible()
  await expect(page.getByTestId('repertoire-selector').locator('option', { hasText: 'Prep vs rival' })).toHaveCount(1)

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page.getByTestId('saved-sparring-game')).toContainText('Your last sparring game was against rival.')
  await expect(page.getByTestId('opponent-usual-moves')).toBeVisible()
})
