import { describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, reactive } from 'vue'
import { positionOf } from '../lib/setlistNav.js'
import { usePieceTurn } from './usePieceTurn.js'

const entries = [
	{ status: 'ok', fileId: 1, label: 'Kyrie' },
	{ status: 'missing', fileId: null, label: 'Gloria' },
	{ status: 'ok', fileId: 3, label: 'Sanctus' },
]

function setup({ index = 0, permitted = true } = {}) {
	const state = reactive({ index, playing: false, positionMs: 0, permitted })
	const clock = { now: 0 }
	const next = vi.fn(() => {
		state.index = 2
	})
	const previous = vi.fn()
	const api = effectScope().run(() => usePieceTurn({
		setlist: () => ({ entries, index: state.index, position: positionOf(entries, state.index) }),
		permitted: () => state.permitted,
		isPlaying: () => state.playing,
		positionMs: () => state.positionMs,
		durationMs: () => 60_000,
		next,
		previous,
		now: () => clock.now,
	}))
	return { state, clock, next, previous, api }
}
const atEdge = () => false
const inside = () => true

describe('usePieceTurn', () => {
	it('offers the next playable piece at the last line and switches on the second step', () => {
		const { api, clock, next } = setup()
		api.step(1, inside)
		expect(api.label.value).toBeNull()
		api.step(1, atEdge)
		expect(api.label.value).toBe('Sanctus')
		clock.now = 200
		api.step(1, atEdge)
		expect(next).not.toHaveBeenCalled()
		clock.now = 1000
		api.step(1, atEdge)
		expect(next).toHaveBeenCalledOnce()
		expect(api.label.value).toBeNull()
	})

	it('withdraws the offer when paging back', () => {
		const { api } = setup()
		api.step(1, atEdge)
		api.step(-1, inside)
		expect(api.label.value).toBeNull()
	})

	it('offers the piece when playback reaches the end, not on a pause', async () => {
		const { api, state, clock, next } = setup()
		const turn = vi.fn(inside)
		state.playing = true
		await nextTick()
		state.positionMs = 20_000
		state.playing = false
		await nextTick()
		expect(api.label.value).toBeNull()
		state.playing = true
		await nextTick()
		state.positionMs = 60_000
		state.playing = false
		await nextTick()
		expect(api.label.value).toBe('Sanctus')
		// What the hint promises holds even with lines left to turn.
		clock.now = 5000
		api.step(1, turn)
		expect(turn).not.toHaveBeenCalled()
		expect(next).toHaveBeenCalledOnce()
	})

	it('offers nothing after the last piece, only pages without permission', () => {
		const last = setup({ index: 2 })
		last.api.step(1, atEdge)
		expect(last.api.label.value).toBeNull()
		const locked = setup({ permitted: false })
		const turn = vi.fn(atEdge)
		locked.api.step(1, turn)
		expect(turn).toHaveBeenCalledOnce()
		expect(locked.api.label.value).toBeNull()
	})
})
