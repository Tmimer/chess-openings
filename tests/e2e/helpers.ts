import type { Page } from '@playwright/test'

/**
 * Play the role of the app's backend and of Lichess: explorer requests go to `/api/lichess/explorer/...` first
 * and to explorer.lichess.ovh only without a backend. Tests must not depend on whether one is running.
 */
export async function routeExplorer(page: Page, answer: (fen: string | null) => unknown): Promise<() => number> {
  let requests = 0
  await page.route(/\/api\/lichess\/explorer\/|explorer\.lichess\.ovh\//, async (route) => {
    requests += 1
    const fen = new URL(route.request().url()).searchParams.get('fen')
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer(fen)) })
  })
  return () => requests
}

const firstVisible = (page: Page, ...testIds: string[]) =>
  page.locator(testIds.map((id) => `[data-testid="${id}"]`).join(', ')).filter({ visible: true }).first()

/** Sync and Venom Builder live in the header on desktop and in the bottom bar on phones. */
export const syncButton = (page: Page) => firstVisible(page, 'sync-btn', 'mobile-sync-tab')
export const builderButton = (page: Page) => firstVisible(page, 'auto-builder-btn', 'mobile-builder-tab')

/** The tree hides its moves while the board asks for one. */
export async function revealTree(page: Page): Promise<void> {
  await page.getByTestId('variation-tree').waitFor()
  const reveal = page.getByTestId('reveal-tree-btn')
  if (await reveal.isVisible()) await reveal.click()
}
