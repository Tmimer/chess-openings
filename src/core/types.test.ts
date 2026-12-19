import { Rating, State, createEmptyCard } from 'ts-fsrs'
import { describe, expect, it } from 'vitest'
import { Chess } from 'chess.js'
import Dexie from 'dexie'
import { fromFsrsCard, normalizeFen, toFsrsCard, toNormalizedFen } from './index'
import type { FSRSCardState } from './index'

const FULL = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1'

describe('toNormalizedFen', () => {
  const afterE4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -'

  it('strips the counters and an en-passant square nobody can use', () => {
    expect(toNormalizedFen(FULL)).toBe(afterE4)
    expect(toNormalizedFen(`  ${FULL.replace(' b ', '  b ')} `)).toBe(afterE4)
    expect(toNormalizedFen(afterE4)).toBe(afterE4)
  })

  it('keeps the square when the capture is legal', () => {
    const legal = 'rnbqkbnr/1pp1pppp/p7/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6'
    expect(toNormalizedFen(`${legal} 0 3`)).toBe(legal)
  })

  it('drops the square when the capturing pawn is pinned', () => {
    // exd6 e.p. would open the e-file: the rook on e8 pins the pawn to the king on e1.
    const pinned = '4r1k1/8/8/3pP3/8/8/8/4K3 w - d6 0 1'
    expect(toNormalizedFen(pinned)).toBe('4r1k1/8/8/3pP3/8/8/8/4K3 w - -')
    // Both pawns leave the fifth rank, which opens it for the rook on h5.
    const horizontal = '6k1/8/8/K2pP2r/8/8/8/8 w - d6 0 1'
    expect(toNormalizedFen(horizontal)).toBe('6k1/8/8/K2pP2r/8/8/8/8 w - -')
  })

  it('gives 1.e4 e5 2.Nf3 one key with and without pseudo en-passant, and through a transposition', () => {
    const key = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq -'
    expect(toNormalizedFen(`${key} 1 2`)).toBe(key)
    const beforeNf3 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq'
    expect(toNormalizedFen(`${beforeNf3} e6 0 2`)).toBe(toNormalizedFen(`${beforeNf3} - 0 2`))
    const play = (...moves: string[]) => {
      const board = new Chess()
      moves.forEach((m) => board.move(m))
      return toNormalizedFen(board.fen({ forceEnpassantSquare: true }))
    }
    expect(play('e4', 'e5', 'Nf3')).toBe(key)
    expect(play('Nf3', 'e5', 'e4')).toBe(key)
  })

  it('agrees with normalizeFen and never throws', () => {
    for (const fen of [FULL, 'rnbqkbnr/1pp1pppp/p7/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3']) {
      expect(toNormalizedFen(fen)).toBe(normalizeFen(fen))
    }
    expect(toNormalizedFen('junk')).toBe('junk')
    expect(toNormalizedFen('a b c e3 0 1')).toBe('a b c -')
    expect(() => normalizeFen('a b c e3 0 1')).toThrow()
  })
})

describe('FSRS card helpers', () => {
  const fen = toNormalizedFen(FULL)

  it('round-trips through JSON and hydrates Date instances', () => {
    const card = createEmptyCard(new Date('2026-01-01T00:00:00.000Z'))
    const state = fromFsrsCard({ ...card, last_review: new Date('2025-12-31T12:00:00.000Z') }, {
      nodeFen: fen,
      repertoireId: 'r1',
      consecutiveColdHits: 1,
    })
    expect(typeof state.due).toBe('string')
    expect(state.lastReviewMs).toBe(Date.parse('2025-12-31T12:00:00.000Z'))
    expect(state.consecutiveColdHits).toBe(1)

    const revived = JSON.parse(JSON.stringify(state)) as FSRSCardState
    const back = toFsrsCard(revived)
    expect(back.due).toBeInstanceOf(Date)
    expect(back.last_review).toBeInstanceOf(Date)
    expect(back.due.toISOString()).toBe('2026-01-01T00:00:00.000Z')
    expect(back.state).toBe(State.New)
    expect('nodeFen' in back).toBe(false)
    expect('lastReviewMs' in back).toBe(false)
  })

  it('handles cards that were never reviewed', () => {
    const state = fromFsrsCard(createEmptyCard(), { nodeFen: fen, repertoireId: 'r1' })
    expect(state.lastReviewMs).toBe(0)
    expect(state.last_review).toBeUndefined()
    expect(toFsrsCard(state).last_review).toBeUndefined()
  })

  it('rejects invalid dates', () => {
    const state = fromFsrsCard(createEmptyCard(), { nodeFen: fen, repertoireId: 'r1' })
    expect(() => toFsrsCard({ ...state, due: 'not-a-date' })).toThrow(RangeError)
  })

  it('exposes ts-fsrs ratings used by the drill protocol', () => {
    expect([Rating.Again, Rating.Hard, Rating.Good, Rating.Easy]).toEqual([1, 2, 3, 4])
  })
})

describe('test environment', () => {
  it('provides IndexedDB via fake-indexeddb', async () => {
    const db = new Dexie('smoke')
    db.version(1).stores({ items: 'id' })
    await db.table('items').put({ id: 1 })
    expect(await db.table('items').count()).toBe(1)
    db.close()
  })
})
