// Part of the microphone score follower (automatic page turning, behind the
// switch `feature_score_follower`): the viewer runs it inside
// lib/steadyFollower.js in workers/followerWorker.js, limited to a range
// around the place.
//
// Finding the place again when the path has fallen out of its band. Pure,
// no DOM, no AudioContext.
//
// The query is the last few seconds of live chroma as CENS (lib/chroma.js):
// smoothed over about a second, it no longer cares where exactly the notes
// fell, only which harmonies followed each other. It is compared against
// every position of every ensemble, at three tempi, and the best match wins.
// Whether it is good enough to move there is for the caller to decide: a
// piece that repeats itself must not be resolved by guessing (F10).
//
// Measured cost per search: positions × ensembles × tempi × query frames ×
// 12 - for 5 minutes at 5 Hz, 8 ensembles, 3 tempi, 20 query frames about
// 8.6 million multiplications. Once per second that is a few milliseconds.

import { similarity, toCens } from './chroma.js'

/** Tempo ratios tried: a rehearsal rarely restarts at the written tempo. */
export const SEARCH_RATES = Object.freeze([0.8, 1, 1.25])

/**
 * Rotate a 12-bin chroma by `semitones` (positive = up).
 *
 * @param {Float32Array} chroma
 * @param {number} semitones
 * @return {Float32Array}
 */
export function rotateChroma(chroma, semitones) {
	const out = new Float32Array(12)
	for (let pc = 0; pc < 12; pc++) {
		out[(((pc + semitones) % 12) + 12) % 12] = chroma[pc]
	}
	return out
}

/**
 * Build the query from recent live frames. The oldest frames are trimmed so
 * that the last CENS frame is centred on the newest tap - the query then
 * ends "now", like the reference position it is compared with.
 *
 * @param {Array<?Float32Array>} frames 12-bin chroma per tap, oldest first, null = nothing heard
 * @param {number} frameMs tap spacing
 * @param {number} censMs CENS spacing of the reference
 * @param {object} [options]
 * @param {number} [options.minShare] share of taps that must have heard something
 * @return {?Float32Array[]} null if too little music was heard
 */
export function buildQuery(frames, frameMs, censMs, { minShare = 0.5 } = {}) {
	const heard = frames.filter(Boolean).length
	if (frames.length === 0 || heard / frames.length < minShare) {
		return null
	}
	const step = Math.max(1, Math.round(censMs / frameMs))
	const trimmed = frames.slice((frames.length - 1) % step)
	return toCens(trimmed, frameMs, { targetMs: censMs, smoothMs: 1000 })
}

/**
 * @typedef {object} SearchCandidate
 * @property {number} endMs score time at the end of the query (= now)
 * @property {number} raw mean similarity over the query (0..1)
 * @property {string} ensemble which ensemble fits
 * @property {number} rate tempo ratio of the match
 */

/**
 * Search the reference.
 *
 * @param {import('./followRef.js').FollowReference} reference
 * @param {Float32Array[]} query CENS frames, oldest first
 * @param {object} [options]
 * @param {number[]} [options.rates]
 * @param {?number[]} [options.range] [fromMs, toMs]: look only at places that end in it -
 *   lib/steadyFollower.js corrects its place nearby and never across the piece
 * @return {?{best: SearchCandidate, scoreAt: (endMs: number) => number}}
 */
export function searchReference(reference, query, { rates = SEARCH_RATES, range = null } = {}) {
	if (!query || query.length < 3) {
		return null
	}
	const censMs = reference.censMs
	const positions = reference.cens[0].length
	const q = query.length
	const first = range ? Math.max(0, Math.ceil(range[0] / censMs)) : 0
	const lastEnd = range ? Math.min(positions - 1, Math.floor(range[1] / censMs)) : positions - 1
	// Best match per end position, over ensembles and tempi.
	const rawAt = new Float32Array(positions).fill(-Infinity)
	const meta = new Array(positions)
	for (let e = 0; e < reference.cens.length; e++) {
		const cens = reference.cens[e]
		for (const rate of rates) {
			const span = Math.round((q - 1) * rate)
			for (let end = Math.max(span, first); end <= lastEnd; end++) {
				let sum = 0
				for (let k = 0; k < q; k++) {
					sum += similarity(query[q - 1 - k], cens[end - Math.round(k * rate)])
				}
				const raw = sum / q
				if (raw > rawAt[end]) {
					rawAt[end] = raw
					meta[end] = { ensemble: reference.ensembles[e].id, rate }
				}
			}
		}
	}
	let best = 0
	for (let i = 1; i < positions; i++) {
		if (rawAt[i] > rawAt[best]) {
			best = i
		}
	}
	if (!Number.isFinite(rawAt[best])) {
		return null
	}
	return {
		// CENS frame i is centred on reference frame i·step, whose middle is
		// half a reference frame later.
		best: { endMs: best * censMs + reference.frameMs / 2, raw: rawAt[best], ...meta[best] },
		// The score near a given place - for comparing the local follower's
		// place against the search result.
		scoreAt: (endMs) => {
			const centre = Math.round(endMs / censMs)
			let max = -Infinity
			for (let i = Math.max(0, centre - 2); i <= Math.min(positions - 1, centre + 2); i++) {
				max = Math.max(max, rawAt[i])
			}
			return max
		},
	}
}
