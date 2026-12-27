import type { Page } from '@playwright/test'
import { Chess } from 'chess.js'

/** Keep the test off the network: everything outside the dev server fails unless a later route answers it. */
export async function blockNetwork(page: Page): Promise<void> {
  await page.route(/^https?:\/\/(?!localhost)/, (route) => route.abort())
  await page.route('**/api/**', (route) => route.fulfill({ status: 503, body: '' }))
}

/** Chess.com, with `[moves, number of games]` played by `username` as Black this month, all drawn. */
export async function mockChessComGames(page: Page, username: string, lines: Array<[string, number]>): Promise<void> {
  const now = new Date()
  const month = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}`
  const games = lines.flatMap(([moves, n], line) =>
    Array.from({ length: n }, (_, i) => ({
      url: `https://www.chess.com/game/live/${line}-${i}`,
      pgn: `[White "someone"]\n[Black "${username}"]\n[Result "1/2-1/2"]\n\n${moves} 1/2-1/2`,
      time_class: 'blitz',
      rules: 'chess',
      end_time: Math.floor(now.getTime() / 1000),
      white: { username: 'someone', rating: 1640, result: 'agreed' },
      black: { username, rating: 1640, result: 'agreed' },
    })),
  )
  const player = `https://api.chess.com/pub/player/${username}`
  await page.route(`${player}/games/archives`, (route) =>
    route.fulfill({ json: { archives: [`${player}/games/${month}`] } }),
  )
  await page.route(`${player}/games/${month}`, (route) => route.fulfill({ json: { games } }))
}

/** A Web Worker speaking UCI that asks `/__engine` (answered by the test) for its moves. */
const ENGINE_WORKER = `
let fen = '', search = 0
onmessage = async ({ data }) => {
  const command = String(data)
  if (command === 'uci') postMessage('uciok')
  if (command === 'isready') postMessage('readyok')
  if (command.startsWith('position fen ')) fen = command.slice(13)
  if (command === 'stop') { search++; postMessage('bestmove 0000') }
  if (command.startsWith('go')) {
    const current = ++search
    const answer = await fetch('/__engine?fen=' + encodeURIComponent(fen)).then((r) => r.json())
    if (current !== search) return
    if (answer.uci) postMessage('info depth 12 multipv 1 score cp ' + answer.cp + ' pv ' + answer.uci)
    else postMessage('info depth 0 score cp 0')
    postMessage('bestmove ' + (answer.uci || '(none)'))
  }
}`

const position = (fen: string) => fen.split(' ').slice(0, 2).join(' ')

/**
 * Replace Stockfish. `answers` maps a line (SAN moves) to the best move there (SAN) and the score for the side
 * to move; everywhere else the position is level and the first legal move is best.
 */
export async function mockEngine(page: Page, answers: Array<{ after: string; best?: string; cp?: number }>): Promise<void> {
  const known = new Map(
    answers.map(({ after, best, cp }) => {
      const board = new Chess()
      for (const san of after.split(' ')) board.move(san)
      const uci = best ? new Chess(board.fen()).move(best).lan : board.moves({ verbose: true })[0]?.lan
      return [position(board.fen()), { uci, cp: cp ?? 0 }]
    }),
  )
  await page.route('**/stockfish/*.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      headers: { 'Cross-Origin-Embedder-Policy': 'credentialless' },
      body: ENGINE_WORKER,
    }),
  )
  await page.route('**/__engine?*', (route) => {
    const fen = new URL(route.request().url()).searchParams.get('fen')!
    const first = new Chess(fen).moves({ verbose: true })[0]?.lan
    return route.fulfill({ json: known.get(position(fen)) ?? { uci: first, cp: 0 } })
  })
}

async function square(page: Page, name: string): Promise<{ x: number; y: number }> {
  const board = page.getByTestId('sparring').locator('cg-board')
  const box = (await board.boundingBox())!
  const wrap = page.getByTestId('sparring').locator('.cg-wrap')
  const black = ((await wrap.getAttribute('class')) ?? '').includes('orientation-black')
  const file = name.charCodeAt(0) - 97
  const rank = Number(name[1]) - 1
  return {
    x: box.x + ((black ? 7 - file : file) + 0.5) * (box.width / 8),
    y: box.y + ((black ? rank : 7 - rank) + 0.5) * (box.width / 8),
  }
}

/** Play a move on the sparring board once it is my turn: tapped (a real touch where there is one) or dragged. */
export async function playOnBoard(page: Page, uci: string, how: 'tap' | 'drag' = 'tap'): Promise<void> {
  await page.getByTestId('sparring').locator('[data-testid="board-wrapper"][data-interactive="true"]').waitFor()
  const from = await square(page, uci.slice(0, 2))
  const to = await square(page, uci.slice(2, 4))
  if (how === 'drag') {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 })
    await page.mouse.move(to.x, to.y, { steps: 4 })
    await page.mouse.up()
    return
  }
  const touch = await page.evaluate(() => navigator.maxTouchPoints > 0)
  const press = (p: { x: number; y: number }) => (touch ? page.touchscreen.tap(p.x, p.y) : page.mouse.click(p.x, p.y))
  await press(from)
  await page.getByTestId('sparring').locator('cg-board square.selected').waitFor({ state: 'attached' })
  await press(to)
}

/** From the start page to the sparring set-up against `username`. */
export async function openSparring(page: Page, username: string): Promise<void> {
  const tab = page.locator('[data-testid="my-games-leaks-tab"], [data-testid="mobile-personal-tab"]')
  await tab.filter({ visible: true }).first().click()
  await page.getByTestId('games-pane-opponent').click()
  await page.getByLabel("Opponent's username").fill(username)
  await page.getByRole('button', { name: 'Show what they play' }).click()
  await page.getByTestId('start-sparring-btn').click()
  await page.getByTestId('sparring-setup').waitFor()
}
