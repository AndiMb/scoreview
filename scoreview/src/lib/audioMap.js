// Between the time of a recording and the time of its score, both ways - from
// the sync points of lib/audioAlign.js. Pure, so the clock on top
// (lib/audioClock.js) stays free of arithmetic.

/** A seek this close to a stretch of the recording belongs to it. */
const SLACK_MS = 1500

/**
 * @typedef {import('./audioAlign.js').SyncPoint} SyncPoint
 */

/**
 * @param {SyncPoint[][]} runs stretches in order; between two the recording
 *   leaves something of the score out
 * @return {{toScore: (audioMs: number) => number, toAudio: (scoreMs: number) => {audioMs: number, missing: boolean}, rateAt: (audioMs: number) => number, endMs: number}}
 */
export function createAudioMap(runs) {
	/**
	 * Outside every run - applause, an introduction, a gap - the score
	 * waits where it last was, or where it is about to begin.
	 *
	 * @param {number} audioMs
	 * @return {number}
	 */
	function toScore(audioMs) {
		let before = runs[0][0].scoreMs
		for (const run of runs) {
			if (audioMs < run[0].audioMs) {
				return before
			}
			if (audioMs <= run.at(-1).audioMs) {
				return between(run, audioMs, 'audioMs', 'scoreMs')
			}
			before = run.at(-1).scoreMs
		}
		return before
	}

	/**
	 * @param {number} scoreMs
	 * @return {{audioMs: number, missing: boolean}} `missing`: the recording
	 *   leaves this place out; the time is where it goes on after it
	 */
	function toAudio(scoreMs) {
		for (const run of runs) {
			if (scoreMs < run[0].scoreMs) {
				// A little before the first note is not a passage left out.
				return { audioMs: run[0].audioMs, missing: run[0].scoreMs - scoreMs > SLACK_MS }
			}
			if (scoreMs <= run.at(-1).scoreMs) {
				return { audioMs: between(run, scoreMs, 'scoreMs', 'audioMs'), missing: false }
			}
		}
		const last = runs.at(-1).at(-1)
		return { audioMs: last.audioMs, missing: scoreMs - last.scoreMs > SLACK_MS }
	}

	/**
	 * How fast the score passes while the recording plays at its own speed.
	 *
	 * @param {number} audioMs
	 * @return {number} score ms per ms of the recording, 0 where the score waits
	 */
	function rateAt(audioMs) {
		const run = runs.find((r) => audioMs >= r[0].audioMs && audioMs < r.at(-1).audioMs)
		if (!run) {
			return 0
		}
		const i = indexIn(run, audioMs, 'audioMs')
		return (run[i + 1].scoreMs - run[i].scoreMs) / (run[i + 1].audioMs - run[i].audioMs)
	}

	return { toScore, toAudio, rateAt, endMs: runs.at(-1).at(-1).audioMs }
}

/**
 * @param {SyncPoint[]} run
 * @param {number} value
 * @param {'audioMs'|'scoreMs'} key
 * @return {number} the last point at or before `value` that has a next one
 */
function indexIn(run, value, key) {
	let lo = 0
	let hi = run.length - 2
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1
		if (run[mid][key] <= value) {
			lo = mid
		} else {
			hi = mid - 1
		}
	}
	return lo
}

/**
 * @param {SyncPoint[]} run
 * @param {number} value
 * @param {'audioMs'|'scoreMs'} from
 * @param {'audioMs'|'scoreMs'} to
 * @return {number}
 */
function between(run, value, from, to) {
	const i = indexIn(run, value, from)
	const a = run[i]
	const b = run[i + 1]
	return a[to] + ((value - a[from]) / (b[from] - a[from])) * (b[to] - a[to])
}
