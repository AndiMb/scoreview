import axios from '@nextcloud/axios'
import { generateUrl } from '@nextcloud/router'
import { computed, getCurrentScope, onScopeDispose, ref, watch } from 'vue'
import { t } from '../l10n.js'
import { isSure, isUsable } from '../lib/audioAlign.js'
import { createAudioClock } from '../lib/audioClock.js'
import { readSync, syncKey, writeSync } from '../lib/audioSyncCache.js'
import { createGeneration } from '../lib/generation.js'
import { serverError } from '../lib/serverError.js'

/** Enough for every pitch the comparison looks at (lib/chroma.js), and a quarter of the memory. */
const ANALYSIS_RATE = 22050
/** Decoded, half an hour is about 300 MB in stereo - more than a phone has to spare. */
const MAX_SECONDS = 30 * 60

/** Something the singer can act on - its message is shown as it is. */
class RecordingError extends Error {}

/**
 * A real recording playing along the notes (E26): the audio files beside the
 * score, one of them compared with the score in a worker
 * (lib/audioAlign.js), and then as the viewer's time source
 * (lib/audioClock.js). Cursor, loop and jumps follow it like any other.
 *
 * @param {object} deps
 * @param {() => (number|string)} deps.fileId
 * @param {import('vue').ShallowRef} deps.clock the viewer's time source
 * @param {() => boolean} deps.ready the score's own playback has finished loading;
 *   before that it would replace the recording as soon as it arrives
 * @param {() => ?string} deps.scoreEtag
 * @param {() => Promise<?object>} deps.input lib/followInput.js, null while the score is not loaded
 * @param {() => number} deps.tempoFactor
 * @return {object}
 */
export function useAudioFile({ fileId, clock, ready, scoreEtag, input, tempoFactor }) {
	/** The audio files beside the score; null until asked for. */
	const files = ref(null)
	/** The recording that plays instead of the score's own sound, or null. */
	const active = ref(null)
	/** 'idle' | 'loading' | 'comparing' */
	const phase = ref('idle')
	const progress = ref(0)
	const pending = ref(null)
	const error = ref('')
	/** Not sure that this is a recording of this score. */
	const doubtful = ref(false)
	/** The last jump went to a place the recording leaves out. */
	const missing = ref(false)

	const generation = createGeneration()
	let worker = null
	let blobUrl = null
	let audio = null

	const baseUrl = (id) => generateUrl('/apps/scoreview/api/scores/{fileId}/audio', { fileId: id })

	async function refresh() {
		const id = fileId()
		try {
			const res = await axios.get(baseUrl(id))
			if (id === fileId()) {
				files.value = res.data.files
				error.value = ''
			}
		} catch (err) {
			if (id === fileId()) {
				error.value = serverError(err, t('The recordings could not be loaded.'))
			}
		}
	}

	/**
	 * @param {{id: number, name: string, etag: string}} file from `files`
	 */
	async function choose(file) {
		if (!ready() || !clock.value) {
			return
		}
		stop()
		const mine = generation.next()
		const stale = () => !generation.isCurrent(mine)
		error.value = ''
		pending.value = file.id
		phase.value = 'loading'
		progress.value = 0
		try {
			const res = await axios.get(`${baseUrl(fileId())}/${file.id}`, {
				responseType: 'arraybuffer',
				onDownloadProgress: ({ loaded, total }) => {
					if (!stale() && total) {
						progress.value = loaded / total
					}
				},
			})
			if (stale()) {
				return
			}
			const url = URL.createObjectURL(new Blob([res.data], { type: res.headers?.['content-type'] ?? '' }))
			let element
			try {
				element = await loadElement(url)
				if (element.duration > MAX_SECONDS) {
					throw new RecordingError(t('This recording is too long. Cut out the piece first.'))
				}
				const alignment = stale() ? null : await compare(file, res.data, stale)
				if (stale() || !clock.value) {
					URL.revokeObjectURL(url)
					return
				}
				attach(file, element, url, alignment)
			} catch (err) {
				URL.revokeObjectURL(url)
				throw err
			}
		} catch (err) {
			if (!stale()) {
				if (err instanceof RecordingError) {
					error.value = err.message
				} else {
					// eslint-disable-next-line no-console
					console.error('ScoreView: could not play the recording along the score:', err)
					error.value = serverError(err, t('The recording could not be loaded.'))
				}
			}
		} finally {
			if (!stale()) {
				phase.value = 'idle'
				pending.value = null
			}
		}
	}

	/**
	 * @param {object} file
	 * @param {ArrayBuffer} bytes the file; empty afterwards (decoding takes it)
	 * @param {() => boolean} stale
	 * @return {Promise<?import('../lib/audioAlign.js').Alignment>}
	 */
	async function compare(file, bytes, stale) {
		const key = syncKey(file, scoreEtag())
		const known = readSync(key)
		if (known) {
			return known
		}
		phase.value = 'comparing'
		progress.value = 0
		const [samples, score] = await Promise.all([decode(bytes), input()])
		if (stale()) {
			return null
		}
		if (!score) {
			throw new Error('no score to compare with')
		}
		const alignment = await runWorker(samples, score)
		if (!isUsable(alignment)) {
			throw new RecordingError(t('This does not seem to be a recording of this score.'))
		}
		writeSync(key, alignment)
		return alignment
	}

	/**
	 * @param {Float32Array} samples
	 * @param {object} score
	 * @return {Promise<?import('../lib/audioAlign.js').Alignment>}
	 */
	function runWorker(samples, score) {
		return new Promise((resolve, reject) => {
			const own = worker = new Worker(new URL('../workers/audioAlignWorker.js', import.meta.url))
			const done = (settle, value) => {
				own.terminate()
				if (worker === own) {
					worker = null
				}
				settle(value)
			}
			own.onmessage = ({ data }) => {
				if (data.type === 'progress') {
					progress.value = data.share
				} else if (data.type === 'done') {
					done(resolve, data.alignment)
				} else {
					done(reject, new Error(data.message))
				}
			}
			own.onerror = (event) => {
				event.preventDefault?.()
				done(reject, new Error(event.message || 'worker failed'))
			}
			own.postMessage({ samples, sampleRate: ANALYSIS_RATE, input: score }, [samples.buffer])
		})
	}

	function attach(file, element, url, alignment) {
		const base = clock.value
		const at = base.getCurrentTimeMs()
		base.pause()
		audio = element
		blobUrl = url
		const own = createAudioClock(base, element, alignment.runs, {
			tempo: tempoFactor(),
			onSeek: (left) => {
				missing.value = left
			},
		})
		clock.value = own
		own.seek(at)
		active.value = file
		doubtful.value = !isSure(alignment)
	}

	/** Back to the score's own sound, at the place reached; also gives up loading. */
	function stop() {
		generation.invalidate()
		worker?.terminate()
		worker = null
		phase.value = 'idle'
		pending.value = null
		if (active.value && clock.value?.detach) {
			const at = clock.value.getCurrentTimeMs()
			const base = clock.value.detach()
			clock.value = base
			base.seek(at)
		}
		letGo()
	}

	function letGo() {
		active.value = null
		doubtful.value = false
		missing.value = false
		audio?.pause()
		audio?.removeAttribute('src')
		audio = null
		if (blobUrl) {
			URL.revokeObjectURL(blobUrl)
			blobUrl = null
		}
	}

	// The session took the time source down (another piece, a reconversion):
	// the recording went with it, and the next score has others beside it.
	watch(clock, (now) => {
		if (now === null) {
			generation.invalidate()
			worker?.terminate()
			worker = null
			phase.value = 'idle'
			pending.value = null
			letGo()
		}
	}, { flush: 'sync' })
	watch(fileId, () => {
		files.value = null
		error.value = ''
	})

	if (getCurrentScope()) {
		onScopeDispose(() => {
			generation.invalidate()
			worker?.terminate()
			letGo()
		})
	}

	return {
		files,
		active,
		phase,
		pending,
		percent: computed(() => Math.round(progress.value * 100)),
		error,
		doubtful,
		missing,
		refresh,
		choose,
		stop,
	}
}

/**
 * @param {string} url
 * @return {Promise<HTMLAudioElement>} once its length is known
 */
function loadElement(url) {
	return new Promise((resolve, reject) => {
		const element = new Audio()
		element.preload = 'auto'
		element.onloadedmetadata = () => resolve(element)
		element.onerror = () => reject(new RecordingError(t('Your browser cannot play this audio file.')))
		element.src = url
	})
}

/**
 * @param {ArrayBuffer} bytes
 * @return {Promise<Float32Array>} mono at ANALYSIS_RATE
 */
async function decode(bytes) {
	let buffer
	try {
		// An OfflineAudioContext decodes straight to the low rate, without
		// a moment at which the whole piece lies in memory at 48 kHz.
		buffer = await new OfflineAudioContext(1, 1, ANALYSIS_RATE).decodeAudioData(bytes)
	} catch {
		throw new RecordingError(t('Your browser cannot play this audio file.'))
	}
	const mono = buffer.getChannelData(0).slice()
	for (let c = 1; c < buffer.numberOfChannels; c++) {
		const channel = buffer.getChannelData(c)
		for (let i = 0; i < mono.length; i++) {
			mono[i] += channel[i]
		}
	}
	return mono
}
