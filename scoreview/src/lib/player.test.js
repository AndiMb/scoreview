import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPlayer, releaseSpareRig } from './player.js'

// Only what createPlayer() touches. What is checked here is the player's own
// bookkeeping around the shared rig, not the sound.
const rigs = vi.hoisted(() => [])

vi.mock('./startTone.js', () => ({ channelsSetUp: () => [], pickToneChannel: () => 0 }))

vi.mock('spessasynth_lib', () => {
	class WorkletSynthesizer {
		constructor() {
			this.isReady = Promise.resolve()
			this.soundBankManager = { addSoundBank: async () => {} }
			this.midiChannels = []
			for (const name of ['connect', 'disconnect', 'stopAll', 'reset', 'setSystemParameter', 'programChange', 'noteOn', 'noteOff']) {
				this[name] = vi.fn()
			}
		}
	}
	class Sequencer {
		constructor(synth) {
			this.paused = true
			this.playbackRate = 1
			this.currentTime = 0
			this.play = vi.fn(() => {
				this.paused = false
			})
			this.pause = vi.fn(() => {
				this.paused = true
			})
			this.events = {}
			this.eventHandler = {
				addEvent: (type, id, cb) => {
					this.events[type] = cb
				},
				removeEvent: (type) => delete this.events[type],
			}
			rigs.push({ synth, sequencer: this })
		}

		loadNewSongList() {
			this.events.songChange()
		}
	}
	return { WorkletSynthesizer, Sequencer }
})

/** Resolves the pending resume() of the context, as a phone does late. */
let finishResume

class FakeAudioContext {
	constructor() {
		this.state = 'suspended'
		this.currentTime = 0
		this.destination = {}
		this.audioWorklet = { addModule: async () => {} }
	}

	createGain() {
		return { gain: { value: 1, cancelScheduledValues() {}, setTargetAtTime() {} }, connect() {}, disconnect() {} }
	}

	createStereoPanner() {
		return { pan: { setValueAtTime() {} }, connect() {}, disconnect() {} }
	}

	resume() {
		return new Promise((resolve) => {
			finishResume = () => {
				this.state = 'running'
				resolve()
			}
		})
	}

	async suspend() {
		this.state = 'suspended'
	}

	async close() {
		this.state = 'closed'
	}
}

const open = () => createPlayer(new ArrayBuffer(0), { key: 'sf', load: async () => new ArrayBuffer(0) }, 'worklet.js')

describe('createPlayer: a rig handed on while the context still wakes', () => {
	beforeEach(() => {
		vi.stubGlobal('AudioContext', FakeAudioContext)
		releaseSpareRig()
		rigs.length = 0
	})

	it('does not start the sequencer the next score has taken over', async () => {
		const first = await open()
		const playing = first.play()
		first.destroy()
		const second = await open()
		finishResume()
		await playing
		expect(rigs).toHaveLength(1)
		expect(rigs[0].sequencer.play).not.toHaveBeenCalled()
		expect(second.isPlaying()).toBe(false)
	})

	it('strikes no start tone on it', async () => {
		const first = await open()
		const tone = first.startTone(60)
		first.destroy()
		finishResume()
		await expect(tone).resolves.toBe(false)
		expect(rigs[0].synth.noteOn).not.toHaveBeenCalled()
	})

	it('a late pause() of the closed score leaves the next one playing', async () => {
		const first = await open()
		first.destroy()
		const second = await open()
		const playing = second.play()
		finishResume()
		await playing
		first.pause()
		expect(second.isPlaying()).toBe(true)
	})
})
