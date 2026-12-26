import { describe, expect, it, vi } from 'vitest'
import { createAudioClock } from './audioClock.js'
import { createSilentClock } from './silentClock.js'

/** The part of an audio element the clock uses. */
class FakeAudio extends EventTarget {
	currentTime = 0
	paused = true
	ended = false
	playbackRate = 1
	async play() {
		this.paused = false
	}

	pause() {
		this.paused = true
	}
}

const runs = [
	[{ audioMs: 5000, scoreMs: 0 }, { audioMs: 9000, scoreMs: 4000 }],
	[{ audioMs: 9200, scoreMs: 10000 }, { audioMs: 11200, scoreMs: 12000 }],
]

function setup(options) {
	const audio = new FakeAudio()
	const base = createSilentClock(15000)
	base.setProgram = vi.fn()
	base.setTempo = vi.fn()
	base.destroy = vi.fn()
	return { audio, base, clock: createAudioClock(base, audio, runs, options) }
}

describe('createAudioClock', () => {
	it('tells and takes score time while the recording runs on its own', async () => {
		const { audio, clock } = setup()
		clock.seek(2000)
		expect(audio.currentTime).toBe(7)
		await clock.play()
		expect(clock.isPlaying()).toBe(true)
		audio.currentTime = 10.2
		expect(clock.getCurrentTimeMs()).toBe(11000)
	})

	it('stands exactly where a jump put it, however the element rounds', () => {
		const { audio, clock } = setup()
		// Browsers keep microseconds; a bar must not become the one before.
		let time = 0
		Object.defineProperty(audio, 'currentTime', { get: () => time, set: (v) => {
			time = Math.floor(v * 1e6) / 1e6
		} })
		clock.seek(1000 / 3)
		expect(clock.getCurrentTimeMs()).toBe(1000 / 3)
	})

	it('stops with the music, not with the applause, and begins again', async () => {
		const { audio, clock } = setup()
		await clock.play()
		audio.currentTime = 11.3
		expect(clock.getCurrentTimeMs()).toBe(12000)
		expect(clock.isPlaying()).toBe(false)
		expect(audio.paused).toBe(true)
		await clock.play()
		expect(audio.currentTime).toBe(5)
	})

	it('does not play on when the place asked for is not in the recording', async () => {
		const onSeek = vi.fn()
		const { audio, clock } = setup({ onSeek })
		await clock.play()
		clock.seek(7000)
		expect(audio.paused).toBe(true)
		expect(onSeek).toHaveBeenLastCalledWith(true)
		clock.seek(1000)
		expect(onSeek).toHaveBeenLastCalledWith(false)
	})

	it('changes the speed of the recording and what waits underneath', () => {
		const { audio, base, clock } = setup({ tempo: 0.8 })
		expect(audio.playbackRate).toBe(0.8)
		expect(audio.preservesPitch).toBe(true)
		clock.setTempo(0.5)
		expect(audio.playbackRate).toBe(0.5)
		expect(base.setTempo).toHaveBeenCalledWith(0.5)
	})

	it('wakes the time loop, and passes on what is not about time', async () => {
		const { base, clock } = setup()
		const wake = vi.fn()
		clock.addEventListener('wake', wake)
		await clock.play()
		clock.seek(0)
		expect(wake.mock.calls.length).toBeGreaterThanOrEqual(2)
		clock.setProgram(1, 52)
		expect(base.setProgram).toHaveBeenCalledWith(1, 52)
		expect(clock.durationMs).toBe(15000)
		expect(clock.getLatencyReport).toBeUndefined()
	})

	it('hands the time source underneath back, or takes it down as well', () => {
		const first = setup()
		expect(first.clock.detach()).toBe(first.base)
		expect(first.base.destroy).not.toHaveBeenCalled()
		const second = setup()
		second.clock.destroy()
		expect(second.base.destroy).toHaveBeenCalled()
	})
})
