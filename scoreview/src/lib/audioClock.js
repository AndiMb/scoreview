// A real recording as the time source of the viewer: the same small interface
// as lib/player.js and lib/silentClock.js, on top of one of them (E26).
//
// Because the cursor, scrolling, the loop and every jump only know this
// interface, they work with a recording without knowing about it. What the
// interface has beyond time - mixer, transposition, the starting tone - goes
// through to the time source underneath, which rests meanwhile and is as the
// singer left it when the recording is put away.

import { createAudioMap } from './audioMap.js'

/**
 * @param {object} base the time source underneath, not playing
 * @param {HTMLAudioElement} audio with the recording loaded
 * @param {import('./audioAlign.js').SyncPoint[][]} runs
 * @param {object} [options]
 * @param {number} [options.tempo] tempo factor to begin with
 * @param {(missing: boolean) => void} [options.onSeek] after every jump: whether
 *   the recording leaves that place out
 * @return {object}
 */
export function createAudioClock(base, audio, runs, { tempo = 1, onSeek = () => {} } = {}) {
	const map = createAudioMap(runs)
	const listeners = { seeked: new Set(), wake: new Set() }
	const announce = (type) => listeners[type].forEach((cb) => cb())
	const wake = () => announce('wake')
	const audioMs = () => audio.currentTime * 1000
	// Keeps the playback's AudioContext awake: the metronome clicks there.
	let release = null
	/** Where the last jump put it, in both times. */
	let landed = null

	// Slower without sounding lower - the point of practising with it.
	audio.preservesPitch = true
	audio.playbackRate = tempo
	for (const type of ['play', 'pause', 'ended', 'seeked']) {
		audio.addEventListener(type, wake)
	}

	function letGo() {
		release?.()
		release = null
	}

	const isPlaying = () => !audio.paused && !audio.ended && audioMs() < map.endMs

	async function play() {
		// At the end of the music, not of the file: applause follows.
		if (audio.ended || audioMs() >= map.endMs) {
			seek(0)
		}
		release ??= base.hold?.('recording') ?? null
		wake()
		await audio.play()
	}

	function pause() {
		audio.pause()
		letGo()
		wake()
	}

	function seek(scoreMs) {
		const { audioMs: target, missing } = map.toAudio(scoreMs)
		audio.currentTime = target / 1000
		landed = { atMs: audioMs(), scoreMs: missing ? map.toScore(target) : scoreMs }
		if (missing) {
			// Playing on would play another passage than the one asked
			// for - and a loop over it would jump back on every frame.
			pause()
		}
		onSeek(missing)
		announce('seeked')
		wake()
	}

	const own = {
		play,
		pause,
		seek,
		isPlaying,
		getCurrentTimeMs() {
			if (audioMs() >= map.endMs && !audio.paused) {
				pause()
			}
			// Exactly the place asked for until it moves on: the element
			// rounds its time, and a hair before a bar line is the bar before.
			return landed?.atMs === audioMs() ? landed.scoreMs : map.toScore(audioMs())
		},
		/** Score time per time on the wall, for the smoothing of the cursor. */
		getRate: () => map.rateAt(audioMs()) * audio.playbackRate,
		setTempo(factor) {
			audio.playbackRate = factor
			base.setTempo?.(factor)
			wake()
		},
		seekIsAsync: false,
		// An audio element reports the time that is heard; the latency of
		// the AudioContext underneath is not its own.
		getLatencyReport: undefined,
		addEventListener: (type, cb) => listeners[type]?.add(cb),
		removeEventListener: (type, cb) => listeners[type]?.delete(cb),
		/** Stop using the recording; the time source underneath lives on. */
		detach() {
			pause()
			for (const type of ['play', 'pause', 'ended', 'seeked']) {
				audio.removeEventListener(type, wake)
			}
			listeners.seeked.clear()
			listeners.wake.clear()
			return base
		},
		destroy() {
			own.detach()
			base.destroy?.()
		},
	}
	return new Proxy(own, {
		get: (target, key) => (key in target ? target[key] : base[key]),
		has: (target, key) => key in target || key in base,
	})
}
