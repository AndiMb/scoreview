import { describe, expect, it } from 'vitest'
import { CONFIRM_AFTER_MS, offerAfterTurn, resolveStep, stoppedAtEnd } from './pieceTurn.js'

const middle = { hasNext: true, hasPrevious: true }

describe('resolveStep', () => {
	it('pages as long as nothing is offered', () => {
		expect(resolveStep(null, 1, 0)).toBe('turn')
	})

	it('switches on the second step, but not on a bouncing pedal', () => {
		const offer = { dir: 1, atMs: 1000 }
		expect(resolveStep(offer, 1, 1000 + CONFIRM_AFTER_MS - 1)).toBe('ignore')
		expect(resolveStep(offer, 1, 1000 + CONFIRM_AFTER_MS)).toBe('switch')
	})

	it('pages back while the next piece is offered', () => {
		expect(resolveStep({ dir: 1, atMs: 0 }, -1, 5000)).toBe('turn')
	})
})

describe('offerAfterTurn', () => {
	it('offers a piece only where the view could not move', () => {
		expect(offerAfterTurn({ moved: true, dir: 1, position: middle, nowMs: 5 })).toBeNull()
		expect(offerAfterTurn({ moved: false, dir: 1, position: middle, nowMs: 5 })).toEqual({ dir: 1, atMs: 5 })
		expect(offerAfterTurn({ moved: false, dir: -1, position: middle, nowMs: 5 })).toEqual({ dir: -1, atMs: 5 })
	})

	it('offers nothing beyond the ends of the list or without one', () => {
		expect(offerAfterTurn({ moved: false, dir: 1, position: { hasNext: false, hasPrevious: true }, nowMs: 5 })).toBeNull()
		expect(offerAfterTurn({ moved: false, dir: -1, position: { hasNext: true, hasPrevious: false }, nowMs: 5 })).toBeNull()
	})
})

describe('stoppedAtEnd', () => {
	it('tells the end from a pause', () => {
		expect(stoppedAtEnd(59_900, 60_000)).toBe(true)
		expect(stoppedAtEnd(30_000, 60_000)).toBe(false)
		expect(stoppedAtEnd(0, 0)).toBe(false)
	})
})
