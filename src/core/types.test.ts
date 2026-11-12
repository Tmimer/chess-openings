import { Rating, State, createEmptyCard } from 'ts-fsrs'
import { describe, expect, it } from 'vitest'
import Dexie from 'dexie'
import { fromFsrsCard, normalizeFen, toFsrsCard, toNormalizedFen } from './index'
import type { FSRSCardState } from './index'

const FULL = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1'

describe('toNormalizedFen', () => {
  it('strips halfmove and fullmove counters', () => {
    expect(toNormalizedFen(FULL)).toBe('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3')
  })
  it('is idempotent and normalizeFen additionally strips pseudo en-passant squares', () => {
    const once = toNormalizedFen(FULL)
    expect(toNormalizedFen(once)).toBe(once)
    expect(normalizeFen(FULL)).toBe('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -')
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
