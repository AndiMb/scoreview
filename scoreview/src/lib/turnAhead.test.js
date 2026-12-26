import { describe, expect, it } from 'vitest'
import { snapAhead, TURN_LEADS, turnAheadFromMs } from './turnAhead.js'

const bars = [0, 2000, 4000, 6000, 8000, 10000] // 2-s bars
const fast = [0, 500, 1000, 1500, 2000, 2500, 3000, 3500, 4000] // half-second bars

describe('turnAheadFromMs', () => {
	it('shows the next view from the start of the last bar', () => {
		expect(turnAheadFromMs({ boundaryMs: 8000, barStartsMs: bars })).toBe(6000)
	})

	it('keeps two seconds of real time in a fast piece', () => {
		expect(turnAheadFromMs({ boundaryMs: 4000, barStartsMs: fast })).toBe(2000)
	})

	it('scales the two seconds with the tempo', () => {
		expect(turnAheadFromMs({ boundaryMs: 8000, barStartsMs: fast.map((ms) => ms * 2), tempoRatio: 2 })).toBe(4000)
	})

	it('never turns more than six seconds early', () => {
		expect(turnAheadFromMs({ boundaryMs: 20000, barStartsMs: [0, 20000] })).toBe(14000)
	})

	it('short waits for the middle of the last bar, early takes two bars', () => {
		expect(turnAheadFromMs({ boundaryMs: 8000, barStartsMs: bars, lead: 'short' })).toBe(7000)
		expect(turnAheadFromMs({ boundaryMs: 8000, barStartsMs: bars, lead: 'early' })).toBe(4000)
	})

	it('leaves the first half of a short view on screen', () => {
		expect(turnAheadFromMs({ boundaryMs: 4000, barStartsMs: bars, lead: 'early', previousBoundaryMs: 0 })).toBe(2000)
		expect(turnAheadFromMs({ boundaryMs: 4000, barStartsMs: bars, previousBoundaryMs: 2000 })).toBe(3000)
	})

	it('falls back to the time rule without bar starts, and to normal for an unknown lead', () => {
		expect(turnAheadFromMs({ boundaryMs: 8000, barStartsMs: [] })).toBe(6000)
		expect(turnAheadFromMs({ boundaryMs: 8000, barStartsMs: bars, lead: 'nonsense' })).toBe(6000)
	})

	it('names the three leads', () => {
		expect(TURN_LEADS).toEqual(['short', 'normal', 'early'])
	})
})

describe('snapAhead', () => {
	const input = { boundariesMs: [8000], barStartsMs: bars }

	it('snaps inside the window and nowhere else', () => {
		expect(snapAhead({ ...input, ms: 5999 })).toBe(5999)
		expect(snapAhead({ ...input, ms: 6000 })).toBe(8000)
		expect(snapAhead({ ...input, ms: 7999 })).toBe(8000)
		expect(snapAhead({ ...input, ms: 8500 })).toBe(8500)
	})

	it('has no window after the last boundary or without boundaries', () => {
		expect(snapAhead({ ...input, ms: 9500 })).toBe(9500)
		expect(snapAhead({ boundariesMs: [], barStartsMs: bars, ms: 9500 })).toBe(9500)
	})

	it('takes the window of the boundary ahead among several', () => {
		const several = { boundariesMs: [4000, 8000], barStartsMs: bars }
		expect(snapAhead({ ...several, ms: 2500 })).toBe(4000)
		expect(snapAhead({ ...several, ms: 4500 })).toBe(4500)
		expect(snapAhead({ ...several, ms: 6500 })).toBe(8000)
	})

	it('shows every one-bar system while it is being sung', () => {
		const single = { boundariesMs: [2000, 4000, 6000], barStartsMs: bars, lead: 'early' }
		expect(snapAhead({ ...single, ms: 2000 })).toBe(2000)
		expect(snapAhead({ ...single, ms: 4100 })).toBe(4100)
	})

	it('passes on what is no time', () => {
		expect(snapAhead({ ...input, ms: null })).toBeNull()
	})
})
