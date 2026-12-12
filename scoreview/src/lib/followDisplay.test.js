import { describe, expect, it } from 'vitest'
import { createFollowDisplay } from './followDisplay.js'

// Systems of four 2-s bars; the singer's part rests in the last bar of the
// first system.
const barStartsMs = Array.from({ length: 12 }, (_, i) => i * 2000)
const systemStartsMs = [0, 8000, 16000]
const frameMs = 50
const line = new Float32Array(24000 / frameMs).fill(60)
line.fill(NaN, 5000 / frameMs, 8000 / frameMs)
const reference = { frameMs, voices: [{ id: 'bass', line }] }
const following = { phase: 'following', tempoRatio: 1, running: true, voice: null }

function display(lead = 'normal') {
	const d = createFollowDisplay({ reference, systemStartsMs, barStartsMs })
	d.setLead(lead)
	return d
}

describe('createFollowDisplay', () => {
	it('shows the place itself away from a system boundary', () => {
		expect(display().shown(following, 3000)).toEqual({ shownMs: 3000, snapped: false })
	})

	it('shows the next system from the start of the last bar', () => {
		expect(display().shown(following, 14000)).toEqual({ shownMs: 16000, snapped: true })
		expect(display().shown(following, 13900).snapped).toBe(false)
	})

	it('turns as early as the singer chose', () => {
		expect(display('short').shown(following, 14500).snapped).toBe(false)
		expect(display('short').shown(following, 15000).shownMs).toBe(16000)
		expect(display('early').shown(following, 12000).shownMs).toBe(16000)
	})

	it('turns in a rest of the own part even earlier', () => {
		// Rest from 5 s: after the release, before the last bar begins.
		expect(display().shown({ ...following, voice: 'bass' }, 5500).shownMs).toBe(8000)
	})

	it('also turns ahead while running on without a match', () => {
		expect(display().shown({ ...following, phase: 'coasting' }, 14000).shownMs).toBe(16000)
	})

	it('stays on the place while the display stands', () => {
		expect(display().shown({ ...following, phase: 'paused', running: false }, 14000)).toEqual({ shownMs: 14000, snapped: true })
		expect(display().shown({ ...following, phase: 'holding', running: false }, 14000).shownMs).toBe(14000)
	})

	it('does not turn back when the singers breathe after the turn', () => {
		const d = display()
		expect(d.shown(following, 14200).shownMs).toBe(16000)
		// A breath: the follower's display stands, the phase stays.
		expect(d.shown({ ...following, running: false }, 14300)).toEqual({ shownMs: 16000, snapped: true })
		expect(d.shown({ ...following, phase: 'paused', running: false }, 14300).shownMs).toBe(16000)
		expect(d.shown({ ...following, phase: 'holding', running: false }, 14300).shownMs).toBe(16000)
		expect(d.shown(following, 14400).shownMs).toBe(16000)
	})

	it('goes back only by a tap', () => {
		const d = display()
		expect(d.shown(following, 14200).shownMs).toBe(16000)
		d.anchor(4000)
		expect(d.shown(following, 4000).shownMs).toBe(4000)
	})

	it('does not turn away from a place the singer just tapped in the last bar', () => {
		const d = display()
		d.anchor(14500)
		expect(d.shown(following, 14500).shownMs).toBe(14500)
		expect(d.shown(following, 15900).shownMs).toBe(15900)
		// The next boundary turns ahead again.
		expect(d.shown(following, 16100).shownMs).toBe(16100)
		expect(d.shown(following, 22000).shownMs).toBe(22000)
	})

	it('turns ahead of the boundary after a tapped one', () => {
		const d = createFollowDisplay({ reference, systemStartsMs: [0, 8000, 16000, 24000], barStartsMs: Array.from({ length: 16 }, (_, i) => i * 2000) })
		d.anchor(14500)
		expect(d.shown(following, 15000).shownMs).toBe(15000)
		expect(d.shown(following, 22000).shownMs).toBe(24000)
	})

	it('passes on that nothing is shown', () => {
		expect(display().shown(following, null)).toEqual({ shownMs: null, snapped: false })
	})
})
