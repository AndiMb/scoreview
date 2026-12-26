import axios from '@nextcloud/axios'
import { generateFilePath, generateUrl } from '@nextcloud/router'
import { ref, shallowRef } from 'vue'
import { t } from '../l10n.js'
import { withAppVersion } from '../lib/assetVersion.js'
import { buildExportPlan, plansForAllParts } from '../lib/exportPlan.js'
import { practiceTrackName } from '../lib/practiceTrackName.js'
import { serverError } from '../lib/serverError.js'

// Ein eigener Webpack-Einstieg (webpack.config.js), versioniert wie das
// Worklet des Players - sonst haenge nach einem Update der alte im Cache.
const WORKER_URL = withAppVersion(generateFilePath('scoreview', 'js', 'scoreview-render-worker.js'), SCOREVIEW_APP_VERSION)

/**
 * Uebe-Track als MP3 in Files (H1) und Tracks fuer alle Stimmen (H10).
 *
 * Gerendert wird im Browser (workers/renderWorker.js), gespeichert ueber
 * Controller\PracticeTrackController. Die Mischung kommt aus dem, was gerade
 * an den Player ging (usePlayback.currentMix) - der Track klingt wie das,
 * was man eben gehoert hat.
 *
 * Abbrechen beendet den Worker; ein angefangener Upload laeuft zu Ende, eine
 * halbe Datei entsteht so nicht (F1.5). Bei „alle Stimmen" bleiben die schon
 * gespeicherten Tracks.
 *
 * @param {object} deps
 * @param {() => number} deps.fileId
 * @param {() => ?ArrayBuffer} deps.midi eine Kopie des MIDI der Partitur
 * @param {() => Promise<?ArrayBuffer>} deps.soundFont
 * @param {() => object} deps.mix usePlayback.currentMix()
 * @param {() => object} deps.base weitere Eingaben fuer buildExportPlan:
 *   transpose, rate, measures, durationMs, baseBpm
 * @param {() => {title: string, composer: string}} deps.score
 * @param {() => ?string} deps.myPartName
 * @param {() => boolean} deps.coach
 * @param {() => Array} deps.mixerChannels
 * @param {() => Array<{partId: string, name: string}>} deps.parts
 * @param {() => number} deps.othersLevel
 * @param {() => ?Map<number, number>} [deps.baseVolumes] CC7 of the score (mixState.js)
 * @return {object}
 */
export function usePracticeExport(deps) {
	const running = ref(false)
	// {stage: 'render'|'encode'|'upload', p: 0..1, index?, count?, part?}
	const progress = ref(null)
	const error = ref('')
	// Nach einem Namenskonflikt: {name, suggested, job} - der Dialog fragt dann
	const conflict = shallowRef(null)
	const saved = ref([])
	// The run in progress: {cancelled, worker, reject}. One object per run, so
	// that a run cancelled during its upload cannot pick up again when a new
	// one resets a shared flag - and its `finally` cannot end the new one.
	let current = null

	const labels = () => ({ fullMix: t('Full mix'), coach: t('Coach'), loop: t('Excerpt') })

	/** Also called when the viewer switches pieces or closes. */
	function cancel() {
		const run = current
		current = null
		conflict.value = null
		if (run) {
			run.cancelled = true
			run.worker?.terminate()
			run.worker = null
			// `terminate()` fires no event: without this the render promise
			// would never settle.
			run.reject?.(new Error('cancelled'))
		}
		running.value = false
		progress.value = null
	}

	/**
	 * @param {object} options
	 * @param {boolean} options.metronome mit Klick
	 * @param {'downbeat'|'all'|'eighths'} [options.mode] the click mode of the
	 *   viewer's metronome (lib/metronome.js) - the track clicks like the room did
	 * @param {boolean} [options.everyBeat] the form before 1.16
	 * @param {?{fromMs: number, toMs: number}} options.range nur der Loop
	 * @param {'folder'|'own'} options.target
	 * @param {?number} options.ownFolder
	 * @param {boolean} [options.replace]
	 */
	async function exportOne(options) {
		const base = deps.base()
		const plan = buildExportPlan({
			...deps.mix(),
			...base,
			range: options.range ?? null,
			metronome: options.metronome ? { mode: options.mode ?? options.everyBeat } : null,
		})
		const part = deps.myPartName()
		const name = practiceTrackName({
			title: deps.score().title,
			part,
			coach: deps.coach(),
			tempoPercent: base.rate * 100,
			transpose: base.transpose,
			loop: options.range !== null && options.range !== undefined,
		}, labels())
		await run([{ name, plan, part }], { target: options.target, ownFolder: options.ownFolder, replace: options.replace === true })
	}

	/**
	 * Je Stimme ein Coach-Track in den Unterordner (H10). Ersetzt vorhandene -
	 * wer neu erzeugt, will die alten nicht daneben liegen haben.
	 *
	 * @param {{metronome: boolean, mode?: string, everyBeat?: boolean}} options
	 */
	async function exportAllParts(options) {
		const base = deps.base()
		const plans = plansForAllParts({
			mixerChannels: deps.mixerChannels(),
			parts: deps.parts(),
			othersLevel: deps.othersLevel(),
			baseVolumes: deps.baseVolumes?.() ?? new Map(),
			programs: deps.mix().programs,
			base: { ...base, metronome: options.metronome ? { mode: options.mode ?? options.everyBeat } : null },
		})
		const jobs = plans.map(({ name, plan }) => ({
			name: practiceTrackName({ title: deps.score().title, part: name, coach: true, tempoPercent: base.rate * 100, transpose: base.transpose }, labels()),
			plan,
			part: name,
		}))
		await run(jobs, { target: 'sub', ownFolder: null, replace: true })
	}

	/**
	 * @param {Array<{name: string, part: ?string, plan?: object, mp3?: ArrayBuffer}>} jobs
	 *   with `mp3` already rendered (resolveConflict)
	 * @param {object} options
	 * @param {string} options.target
	 * @param {?number} options.ownFolder
	 * @param {boolean} options.replace
	 * @param {number|string} [options.fileId] the score the tracks belong to
	 */
	async function run(jobs, { target, ownFolder, replace, fileId = deps.fileId() }) {
		// fileId is taken now, not at upload time: rendering takes a while, and
		// a leader may switch the piece meanwhile - the tracks belong next to
		// THIS one.
		const toRender = jobs.some((job) => !job.mp3)
		const midi = toRender ? deps.midi() : null
		const soundFont = toRender ? await deps.soundFont() : null
		if (toRender && (!midi || !soundFont)) {
			error.value = t('The sound is not loaded yet.')
			return
		}
		cancel()
		const self = { cancelled: false, worker: null, reject: null }
		current = self
		running.value = true
		error.value = ''
		saved.value = []
		try {
			for (let i = 0; i < jobs.length && !self.cancelled; i++) {
				const job = jobs[i]
				const mp3 = job.mp3 ?? await renderInWorker(self, {
					midi: midi.slice(0),
					// Already a copy of ours, tens of MB: the last job may have it.
					soundFont: i === jobs.length - 1 ? soundFont : soundFont.slice(0),
					plan: job.plan,
					tags: { title: job.name.replace(/\.mp3$/i, ''), artist: deps.score().composer, album: deps.score().title, comment: job.part ?? '' },
				}, (stage, p) => {
					progress.value = { stage, p, index: i + 1, count: jobs.length, part: job.part }
				})
				if (self.cancelled) {
					break
				}
				progress.value = { stage: 'upload', p: 0, index: i + 1, count: jobs.length, part: job.part }
				const result = await upload(fileId, mp3, job.name, target, ownFolder, replace)
				if (self.cancelled) {
					break
				}
				if (result.conflict) {
					conflict.value = { name: job.name, suggested: result.suggested, retry: { mp3, part: job.part, fileId, target, ownFolder } }
					break
				}
				saved.value = [...saved.value, result]
			}
		} catch (err) {
			if (!self.cancelled) {
				error.value = serverError(err, err?.message ?? String(err))
			}
		} finally {
			self.worker?.terminate()
			self.worker = null
			self.reject = null
			if (current === self) {
				current = null
				running.value = false
				progress.value = null
			}
		}
	}

	function renderInWorker(self, job, onProgress) {
		return new Promise((resolve, reject) => {
			const worker = new Worker(WORKER_URL)
			self.worker = worker
			self.reject = reject
			worker.onmessage = ({ data }) => {
				if (data.type === 'progress') {
					onProgress(data.stage, data.p)
				} else if (data.type === 'done') {
					resolve(data.mp3)
				} else if (data.type === 'error') {
					reject(new Error(data.message))
				}
			}
			worker.onerror = (e) => reject(new Error(e.message || 'Worker failed'))
			worker.postMessage(job, [job.midi, job.soundFont])
		})
	}

	async function upload(fileId, mp3, name, target, ownFolder, replace) {
		const params = new URLSearchParams({ name, target, replace: replace ? '1' : '0' })
		if (ownFolder !== null && ownFolder !== undefined) {
			params.set('ownFolder', String(ownFolder))
		}
		const url = generateUrl('/apps/scoreview/api/scores/{fileId}/practice-tracks', { fileId }) + '?' + params.toString()
		try {
			const res = await axios.post(url, mp3, { headers: { 'Content-Type': 'audio/mpeg' } })
			return res.data
		} catch (err) {
			if (err?.response?.status === 409 && err.response.data?.reason === 'exists') {
				return { conflict: true, suggested: err.response.data.suggested ?? null }
			}
			throw err
		}
	}

	/**
	 * Nach einem Konflikt: ersetzen oder unter dem Vorschlag speichern - the
	 * track already rendered, next to the score it was rendered from.
	 *
	 * @param {'replace'|'rename'} how
	 */
	async function resolveConflict(how) {
		const c = conflict.value
		conflict.value = null
		if (!c) {
			return
		}
		const { mp3, part, fileId, target, ownFolder } = c.retry
		await run([{ name: how === 'rename' ? c.suggested : c.name, part, mp3 }], { target, ownFolder, replace: how === 'replace', fileId })
	}

	return { running, progress, error, conflict, saved, exportOne, exportAllParts, resolveConflict, cancel }
}
