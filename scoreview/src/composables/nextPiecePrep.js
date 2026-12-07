import axios from '@nextcloud/axios'
import { generateUrl } from '@nextcloud/router'
import { prepareSvgPage } from '../components/svgPageLoad.js'
import { afterPaint } from '../lib/afterPaint.js'
import { loadPictureArtifacts } from './pictureArtifacts.js'

/** Pages of the next piece made ready: what a phone shows first. */
const PAGES_AHEAD = 2

/** How long a step may wait for an idle moment before it runs anyway. */
const IDLE_TIMEOUT_MS = 3000

/**
 * @param {() => void} fn
 * @return {() => void} cancel
 */
function whenIdle(fn) {
	if (typeof requestIdleCallback === 'function') {
		const handle = requestIdleCallback(fn, { timeout: IDLE_TIMEOUT_MS })
		return () => cancelIdleCallback(handle)
	}
	// Safari has no requestIdleCallback.
	const timer = setTimeout(fn, 200)
	return () => clearTimeout(timer)
}

/**
 * Makes the next piece of a set list ready while the current one is open
 * (E11): its status, its artifacts and MIDI in the browser's cache (they
 * are delivered `immutable`), its first pages fetched and sanitized in the
 * page cache (components/svgPageLoad.js). The switch then finds all of it
 * there - measured at 4x CPU throttling, sanitizing alone took ~0.8 s of a
 * switch.
 *
 * Only what the server has converted already: a piece still converting, or
 * one the browser would have to convert (E7), is left alone - the warm-up of
 * the set list (SetlistService::preconvert()) takes care of the first, and
 * converting in the browser ahead of time would compete with the open
 * score. Errors stay here: the real switch asks again and reports.
 *
 * One preparation at a time; a newer one, or cancel(), ends the older.
 *
 * @return {{prepare: (fileId: number|string) => void, cancel: () => void}}
 */
export function createNextPiecePrep() {
	let generation = 0
	let cancelStep = null

	function cancel() {
		generation++
		cancelStep?.()
		cancelStep = null
	}

	/**
	 * Runs fn after the next paint and an idle moment, unless cancelled.
	 *
	 * @param {number} mine
	 * @return {Promise<boolean>} false when cancelled meanwhile
	 */
	function quietMoment(mine) {
		return new Promise((resolve) => {
			const cancelPaint = afterPaint(() => {
				const cancelIdle = whenIdle(() => resolve(mine === generation))
				cancelStep = () => {
					cancelIdle()
					resolve(false)
				}
			})
			cancelStep = () => {
				cancelPaint()
				resolve(false)
			}
		})
	}

	async function run(fileId, mine) {
		if (!await quietMoment(mine)) {
			return
		}
		const status = (await axios.get(generateUrl('/apps/scoreview/api/scores/{fileId}/status', { fileId }))).data
		if (mine !== generation || status?.status !== 'ready' || !status.files) {
			return
		}
		const { files } = status
		await Promise.all([
			loadPictureArtifacts(files),
			files.midi ? axios.get(files.midi, { responseType: 'arraybuffer' }) : null,
		])
		// Sanitizing is main-thread work - one page per quiet moment.
		for (let i = 0; i < Math.min(PAGES_AHEAD, files.pages?.length ?? 0); i++) {
			if (!await quietMoment(mine)) {
				return
			}
			prepareSvgPage(files.pages[i], i)
		}
	}

	/** @param {number|string} fileId */
	function prepare(fileId) {
		cancel()
		const mine = generation
		run(fileId, mine).catch(() => {
			// Only a head start - the switch fetches and reports for itself.
		})
	}

	return { prepare, cancel }
}
