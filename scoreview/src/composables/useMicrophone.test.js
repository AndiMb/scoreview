import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { useMicrophone } from './useMicrophone.js'
import { useRecorder } from './useRecorder.js'
import { useTuner } from './useTuner.js'

// Read while useMicrophone.js is imported (webpack's DefinePlugin sets it).
vi.hoisted(() => {
	globalThis.SCOREVIEW_APP_VERSION = '0'
})
vi.mock('@nextcloud/router', () => ({ generateFilePath: () => '/worklet.js', generateUrl: (url) => url }))
vi.mock('@nextcloud/axios', () => ({ default: { get: vi.fn(async () => ({ data: {} })), post: vi.fn(async () => ({ data: {} })) } }))
vi.mock('../l10n.js', () => ({ t: (text) => text }))

let track
let answerPrompt
async function flush() {
	for (let i = 0; i < 20; i++) {
		await Promise.resolve()
	}
}

class FakeContext {
	constructor() {
		this.state = 'running'
		this.currentTime = 0
		this.destination = {}
		this.audioWorklet = { addModule: async () => {} }
	}

	async resume() {}

	async close() {}

	createMediaStreamSource() {
		return { connect() {}, disconnect() {} }
	}
}

beforeEach(() => {
	vi.stubGlobal('AudioContext', FakeContext)
	vi.stubGlobal('AudioWorkletNode', class {
		constructor() {
			this.port = { postMessage() {}, onmessage: null }
		}

		connect() {}

		disconnect() {}
	})
	vi.stubGlobal('Worker', class {
		postMessage() {}

		terminate() {}
	})
	track = { stop: vi.fn(), getSettings: () => ({}), addEventListener() {} }
	vi.stubGlobal('navigator', {
		mediaDevices: {
			getUserMedia: () => new Promise((resolve) => {
				answerPrompt = () => resolve({ getAudioTracks: () => [track], getTracks: () => [track] })
			}),
		},
	})
})

describe('useMicrophone', () => {
	it('switched off during the prompt, it ends up off and answers null', async () => {
		const microphone = useMicrophone({ audioContext: () => null })
		const handle = microphone.acquire('tuner')
		microphone.release('tuner')
		answerPrompt()
		await expect(handle).resolves.toBeNull()
		expect(microphone.consumers.value).toEqual([])
		expect(track.stop).toHaveBeenCalled()
	})

	it('off and on again during the prompt keeps the microphone for the second time', async () => {
		const microphone = useMicrophone({ audioContext: () => null })
		const first = microphone.acquire('tuner')
		microphone.release('tuner')
		const second = microphone.acquire('tuner')
		answerPrompt()
		await expect(first).resolves.toBeNull()
		expect(await second).not.toBeNull()
		expect(microphone.consumers.value).toEqual(['tuner'])
		expect(track.stop).not.toHaveBeenCalled()
	})

	it('one user leaving does not take the chain from another that is still starting', async () => {
		const microphone = useMicrophone({ audioContext: () => null })
		const tuner = microphone.acquire('tuner')
		const recorder = microphone.acquire('recorder')
		microphone.release('tuner')
		answerPrompt()
		await tuner
		expect(await recorder).not.toBeNull()
		expect(track.stop).not.toHaveBeenCalled()
		microphone.release('recorder')
		expect(track.stop).toHaveBeenCalled()
	})

	it('turnOff() during the prompt leaves nothing on', async () => {
		const microphone = useMicrophone({ audioContext: () => null })
		const handle = microphone.acquire('tuner')
		microphone.turnOff()
		answerPrompt()
		await expect(handle).resolves.toBeNull()
		expect(microphone.active.value).toBe(false)
		expect(track.stop).toHaveBeenCalled()
	})
})

describe('users of the microphone, off and on again during the prompt', () => {
	it('the tuner hears', async () => {
		const microphone = useMicrophone({ audioContext: () => null })
		const tuner = useTuner({ microphone, referenceHz: () => 440 })
		tuner.toggle()
		tuner.toggle()
		tuner.toggle()
		answerPrompt()
		await flush()
		expect(tuner.active.value).toBe(true)
		expect(microphone.consumers.value).toEqual(['tuner'])
		expect(track.stop).not.toHaveBeenCalled()
		tuner.stop()
		expect(track.stop).toHaveBeenCalled()
	})

	it('the recorder records', async () => {
		const microphone = useMicrophone({ audioContext: () => null })
		const recorder = useRecorder({
			microphone,
			fileId: () => 1,
			enabled: () => true,
			maxPerScore: () => 5,
			maxSeconds: () => 60,
			clock: () => ({ getCurrentTimeMs: () => 0 }),
			audioContext: () => null,
			holdAudio: () => () => {},
			isPlaying: () => true,
			playing: ref(true),
			play: async () => {},
			pause: () => {},
			seek: () => {},
			tempoFactor: () => 1,
			setTempoFactor: () => {},
			setAccompanimentGain: () => {},
			referenceHz: () => 440,
			latencyMs: () => 0,
			currentTimeMs: () => 0,
			startCountIn: () => {},
			clearCountIn: () => {},
		})
		recorder.start()
		recorder.stop()
		recorder.start()
		answerPrompt()
		await flush()
		expect(recorder.phase.value).toBe('recording')
		expect(microphone.consumers.value).toEqual(['recorder'])
		expect(track.stop).not.toHaveBeenCalled()
	})
})
