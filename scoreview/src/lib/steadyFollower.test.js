import { describe, expect, it } from 'vitest'
import { buildFollowReference } from './followRef.js'
import { createSteadyFollower } from './steadyFollower.js'

// 60 s of quarter notes (500 ms) that do not repeat within a few seconds,
// with a two-second rest of everyone at 30 s.
const pitches = Array.from({ length: 120 }, (_, i) => 55 + ((i * 7 + Math.floor(i / 5) * 3) % 17))
const notes = pitches
	.map((p, i) => ({ onMs: i * 500, offMs: i * 500 + 480, pitch: p, channel: 0 }))
	.filter((n) => n.onMs < 30000 || n.onMs >= 32000)
const DURATION = 60000
const reference = buildFollowReference(notes, [{ id: 'v', label: 'Voice', channels: [0], vocal: true }], { durationMs: DURATION })

/** A live frame as the AnalyserNode chain would deliver it, from the reference at a score time. */
function frameAt(scoreMs) {
	const e = reference.ensembles[0]
	const f = Math.min(reference.frames - 1, Math.floor(scoreMs / reference.frameMs))
	if (e.silent[f]) {
		return { c36: null, levelDb: -Infinity }
	}
	const c36 = new Float32Array(36)
	for (let pc = 0; pc < 12; pc++) {
		c36[pc * 3 + 1] = e.chroma[f * 12 + pc]
	}
	return { c36, levelDb: -10 }
}

/** Sound that fits nothing in the score: all twelve classes alike. */
const noise = () => ({ c36: new Float32Array(36).fill(1), levelDb: -10 })
const silence = () => ({ c36: null, levelDb: -Infinity })

/**
 * Feed a follower: `sound(atMs)` gives the frame, taps every `everyMs`.
 * Collects the shown place after each tap.
 */
function run(follower, fromMs, toMs, sound, everyMs = 50) {
	const out = []
	for (let at = fromMs; at < toMs; at += everyMs) {
		const state = follower.step(sound(at), at)
		out.push({ atMs: at, shownMs: follower.shownMs(at), phase: state.phase, jumped: state.jumped })
	}
	return out
}

function started(options) {
	const follower = createSteadyFollower(reference, { windowMs: 0, ...options })
	follower.anchor(0, 0)
	return follower
}

const largestStep = (taps) => Math.max(...taps.slice(1).map((t, i) => t.shownMs - taps[i].shownMs))
const smallestStep = (taps) => Math.min(...taps.slice(1).map((t, i) => t.shownMs - taps[i].shownMs))

describe('createSteadyFollower', () => {
	it('shows nothing and searches nowhere before the singer taps a place', () => {
		const follower = createSteadyFollower(reference, { windowMs: 0 })
		const taps = run(follower, 0, 3000, frameAt)
		expect(taps.every((t) => t.phase === 'searching' && t.shownMs === null)).toBe(true)
	})

	it('follows from the tapped place', () => {
		const follower = started()
		const taps = run(follower, 0, 10000, frameAt)
		expect(taps.at(-1).phase).toBe('following')
		expect(Math.abs(taps.at(-1).shownMs - 10000)).toBeLessThan(400)
	})

	it('never moves back and never leaps while following', () => {
		const taps = run(started(), 0, 20000, frameAt)
		expect(smallestStep(taps)).toBeGreaterThanOrEqual(0)
		expect(largestStep(taps)).toBeLessThanOrEqual(400)
	})

	it('runs on at the last tempo through sound that fits nothing, and turns back to following', () => {
		const follower = started()
		run(follower, 0, 10000, frameAt)
		const blurred = run(follower, 10000, 14000, noise)
		expect(blurred.at(-1).phase).toBe('coasting')
		expect(Math.abs(blurred.at(-1).shownMs - 14000)).toBeLessThan(600)
		const after = run(follower, 14000, 20000, frameAt)
		expect(after.at(-1).phase).toBe('following')
		expect(Math.abs(after.at(-1).shownMs - 20000)).toBeLessThan(400)
		expect(smallestStep([...blurred, ...after])).toBeGreaterThanOrEqual(0)
		expect(largestStep([...blurred, ...after])).toBeLessThanOrEqual(400)
	})

	it('stops running on after coastMaxMs and asks for a tap', () => {
		const follower = started({ coastMaxMs: 3000 })
		run(follower, 0, 10000, frameAt)
		const blurred = run(follower, 10000, 20000, noise)
		expect(blurred.at(-1).phase).toBe('holding')
		// One second until it counts as coasting, then three of running on.
		expect(blurred.at(-1).shownMs).toBeLessThan(14600)
		expect(blurred.at(-1).shownMs).toBe(blurred.at(-20).shownMs)
	})

	it('does not run on longer than it has followed before', () => {
		const follower = started()
		run(follower, 0, 2500, frameAt)
		const blurred = run(follower, 2500, 10000, noise)
		expect(blurred.at(-1).phase).toBe('holding')
		expect(blurred.at(-1).shownMs).toBeLessThan(6500)
	})

	it('keeps its place while nobody sings, however many taps go missing', () => {
		const follower = started()
		// A minute of talk after the tap, every fifth tap lost to a busy phone.
		for (let i = 0; i < 1200; i++) {
			if (i % 5 !== 4) {
				follower.step(silence(), i * 50)
			}
		}
		const taps = run(follower, 60000, 66000, (at) => frameAt(at - 60000))
		expect(taps.at(-1).phase).toBe('following')
		expect(Math.abs(taps.at(-1).shownMs - 6000)).toBeLessThan(400)
	})

	it('does not go where the sound of a far place points', () => {
		const follower = started()
		run(follower, 0, 10000, frameAt)
		// The choir is at 10 s; what is heard belongs 30 s further on.
		const taps = run(follower, 10000, 16000, (at) => frameAt(at + 30000))
		expect(Math.max(...taps.map((t) => t.shownMs))).toBeLessThan(20000)
		expect(largestStep(taps)).toBeLessThanOrEqual(400)
		expect(smallestStep(taps)).toBeGreaterThanOrEqual(0)
	})

	it('catches up, without a leap, when the choir is a few seconds ahead of it', () => {
		const follower = started()
		run(follower, 0, 10000, frameAt)
		// Out of the band of the local path (3 s): the follower fell behind.
		const taps = run(follower, 10000, 22000, (at) => frameAt(at + 6000))
		expect(Math.abs(taps.at(-1).shownMs - 28000)).toBeLessThan(600)
		expect(largestStep(taps)).toBeLessThanOrEqual(400)
		expect(smallestStep(taps)).toBeGreaterThanOrEqual(0)
	})

	it('waits, without going back, when the choir is a few seconds behind it', () => {
		const follower = started()
		run(follower, 0, 20000, frameAt)
		const taps = run(follower, 20000, 34000, (at) => frameAt(at - 6000))
		expect(Math.abs(taps.at(-1).shownMs - 28000)).toBeLessThan(600)
		expect(smallestStep(taps)).toBeGreaterThanOrEqual(0)
	})

	it('stands in silence without asking for a tap, and goes on when the singing does', () => {
		const follower = started()
		run(follower, 0, 10000, frameAt)
		const quiet = run(follower, 10000, 15000, silence)
		expect(quiet.at(-1).phase).toBe('paused')
		expect(quiet.at(-1).shownMs).toBe(quiet.at(-20).shownMs)
		// They go on where they stopped.
		const after = run(follower, 15000, 21000, (at) => frameAt(at - 5000))
		expect(after.at(-1).phase).toBe('following')
		expect(Math.abs(after.at(-1).shownMs - 16000)).toBeLessThan(400)
	})

	it('waits at the tapped place while nobody sings yet', () => {
		const follower = started()
		const quiet = run(follower, 0, 3000, silence)
		expect(quiet.at(-1).phase).toBe('paused')
		expect(Math.abs(quiet.at(-1).shownMs)).toBeLessThanOrEqual(200)
	})

	it('waits rather than asks for a tap when talk follows the tap', () => {
		const follower = started()
		const talk = run(follower, 0, 6000, noise)
		expect(talk.at(-1).phase).toBe('paused')
		expect(talk.at(-1).shownMs).toBeLessThanOrEqual(1500)
		const sung = run(follower, 6000, 12000, (at) => frameAt(at - 6000))
		expect(sung.at(-1).phase).toBe('following')
		expect(Math.abs(sung.at(-1).shownMs - 6000)).toBeLessThan(400)
	})

	it('follows through a written rest of everyone', () => {
		const follower = createSteadyFollower(reference, { windowMs: 0 })
		follower.anchor(26000, 26000)
		const through = run(follower, 26000, 36000, frameAt)
		expect(through.at(-1).phase).toBe('following')
		expect(Math.abs(through.at(-1).shownMs - 36000)).toBeLessThan(400)
		expect(smallestStep(through)).toBeGreaterThanOrEqual(0)
	})

	it('says whether the display runs', () => {
		const follower = started()
		expect(follower.step(silence(), 0).running).toBe(false)
		for (let at = 50; at < 3000; at += 50) {
			follower.step(frameAt(at), at)
		}
		expect(follower.state().running).toBe(true)
	})

	it('takes a tap at once in every state, also backwards', () => {
		const follower = started({ coastMaxMs: 2000 })
		run(follower, 0, 10000, frameAt)
		run(follower, 10000, 16000, noise)
		follower.anchor(4000, 16000)
		const state = follower.step(frameAt(4000), 16000)
		expect(state.phase).toBe('following')
		expect(state.jumped).toBe(true)
		expect(Math.abs(follower.shownMs(16000) - 4000)).toBeLessThanOrEqual(200)
		expect(follower.step(frameAt(4050), 16050).jumped).toBe(false)
	})

	it('does not run past the end of the piece', () => {
		const follower = createSteadyFollower(reference, { windowMs: 0 })
		follower.anchor(50000, 0)
		run(follower, 0, 9000, (at) => frameAt(50000 + at))
		const taps = run(follower, 9000, 15000, noise)
		expect(Math.max(...taps.map((t) => t.shownMs))).toBeLessThanOrEqual(DURATION)
	})

	it('says the display stands once it has reached the end', () => {
		const follower = createSteadyFollower(reference, { windowMs: 0 })
		follower.anchor(DURATION - 5000, 0)
		// The last chord is held on after the end.
		const atEnd = []
		for (let at = 0; at < 7000; at += 50) {
			const state = follower.step(frameAt(Math.min(DURATION - 50, DURATION - 5000 + at)), at)
			if (DURATION - follower.shownMs(at) < 50 && state.phase !== 'holding') {
				atEnd.push(state.running)
			}
		}
		expect(atEnd.length).toBeGreaterThan(5)
		expect(atEnd).not.toContain(true)
	})

	it('keeps following when taps go missing', () => {
		const follower = started()
		run(follower, 0, 5000, frameAt)
		// Every tap 500 ms late for ten seconds, then a gap of a second and a half.
		const sparse = run(follower, 5000, 15000, frameAt, 500)
		const after = run(follower, 16500, 20000, frameAt)
		const all = [...sparse, ...after]
		expect(all.every((t) => t.phase === 'following')).toBe(true)
		expect(Math.abs(after.at(-1).shownMs - 20000)).toBeLessThan(400)
		expect(smallestStep(all)).toBeGreaterThanOrEqual(0)
		// A step may cover the time that passed, and a little catching up.
		for (let i = 1; i < all.length; i++) {
			const passed = all[i].atMs - all[i - 1].atMs
			expect(all[i].shownMs - all[i - 1].shownMs).toBeLessThanOrEqual(passed * 1.2 + 400)
		}
	})

	it('measures the tempo right when the taps come at an odd interval', () => {
		const follower = started()
		// A stretched timer: 74 ms is neither one frame nor two.
		const taps = run(follower, 0, 20000, frameAt, 74)
		const tempo = follower.state().tempoRatio
		expect(tempo).toBeGreaterThan(0.9)
		expect(tempo).toBeLessThan(1.1)
		expect(Math.abs(taps.at(-1).shownMs - taps.at(-1).atMs)).toBeLessThan(400)
		// Running on from there does not overshoot.
		const from = taps.at(-1).atMs + 74
		const blurred = run(follower, from, from + 4000, noise, 74)
		expect(Math.abs(blurred.at(-1).shownMs - blurred.at(-1).atMs)).toBeLessThan(700)
	})

	it('does not carry the display through a long stall', () => {
		const follower = started()
		run(follower, 0, 10000, frameAt)
		// The page was asleep for half a minute.
		const state = follower.step(noise(), 40000)
		expect(follower.shownMs(40000)).toBeLessThan(14000)
		expect(['following', 'coasting', 'holding']).toContain(state.phase)
	})

	it('says the display stands while it waits for the choir to catch up', () => {
		const follower = started()
		run(follower, 0, 20000, frameAt)
		// The choir is three seconds behind the display.
		let waited = 0
		let before = null
		for (let at = 20000; at < 30000; at += 50) {
			const state = follower.step(frameAt(at - 3000), at)
			const now = follower.shownMs(at)
			if (now === before && state.phase === 'following') {
				expect(state.running).toBe(false)
				waited++
			}
			before = now
		}
		expect(waited).toBeGreaterThan(10)
	})

	it('follows a choir at half the tempo and through a held chord', () => {
		const follower = started()
		const slow = run(follower, 0, 20000, (at) => frameAt(at / 2))
		expect(slow.at(-1).phase).toBe('following')
		expect(Math.abs(slow.at(-1).shownMs - 10000)).toBeLessThan(600)
		// A fermata: the same chord for four seconds, then on.
		const held = run(follower, 20000, 24000, () => frameAt(10000))
		const on = run(follower, 24000, 30000, (at) => frameAt(10000 + (at - 24000) / 2))
		expect(['following', 'coasting']).toContain(held.at(-1).phase)
		expect(on.at(-1).phase).toBe('following')
		expect(Math.abs(on.at(-1).shownMs - 13000)).toBeLessThan(1000)
		expect(smallestStep([...slow, ...held, ...on])).toBeGreaterThanOrEqual(0)
	})
})
