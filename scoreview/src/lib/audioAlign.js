// Lay a real recording of a piece along its score: where in the audio file
// each moment of the score is heard - pure, no DOM and no AudioContext, so
// the worker, the tests and a measurement in Node compute the same.
//
// The whole recording is there at once, so this is an offline alignment
// (dynamic time warping, Müller, Fundamentals of Music Processing, ch. 3
// and 7), not the microphone follower: it may look ahead and needs no
// starting place. Compared is chroma, for the reasons in lib/chroma.js.
//
// Three passes, coarse to fine: 600 ms frames find by how many semitones the
// recording is off, 200 ms frames find the way through the piece, 50 ms
// frames with note onsets place it to the beat. Only the first two see the
// whole recording; the last one stays near the way they found.
//
// **What a recording may leave out.** Hardly any choir sings every repeat
// and verse of the file. The way may therefore skip from the end of any bar
// to the start of a later one, begin at a later bar and end early - at a
// price, so that it does so only where the music really does not match.
// What the recording has beyond the score (an introduction, applause, a
// spoken word) lies before or after the way and costs little.

import { analyserSpectrum, chroma36, createTuningState, fftSizeFor, fold12, frameTuningCents, normalize, similarity, toCens } from './chroma.js'
import { FRAME_MS, framesOf, notesToChroma } from './followRef.js'

/** Semitones a choir may sing the piece higher or lower than written. */
const ROTATIONS = [0, -1, 1, -2, 2, -3, 3]

/** Spacing of the pass that picks the transposition, and of the one that finds the way. */
const ROTATION_MS = 600
const WAY_MS = 200
/** Above this many cells the way is searched in coarser frames - memory, not time. */
const MAX_CELLS = 12_000_000

/** Cost of a skip, and of every second of the score skipped with it. */
const SKIP_COST_MS = 1000
const SKIP_RATE = 0.3
/**
 * Cost of sound the way leaves unused before its start and after its end.
 * Small, or applause would be forced into the score - but not nothing:
 * measured on real recordings, a way that may stop for free stops at the
 * first passage that fits badly and gives up the minute after it.
 */
const UNUSED_COST = 0.08
/** Cost of the score waiting (a fermata, a breath) while the audio runs on. */
const HOLD_COST = 0.15
/** Cost of a frame where one side is silent and says nothing either way. */
const SILENT_COST = 0.35

/** Pitch of the recording: one value per this many frames (5 s), its grid and reach in cents. */
const PITCH_FRAMES = 100
const PITCH_STEP = 10
const PITCH_REACH = 350
/** How much the pitch resists moving: 10 cents in 5 s are cheap, 40 are not. */
const PITCH_INERTIA = 0.1

/** What is left of a note one frame after its end (about a second to silence). */
const RING = 0.85

/** How far the fine pass may leave the way of the pass before. */
const BAND_MS = 800
/** Spacing of the sync points handed out. */
const POINT_MS = 500

/**
 * Below the first mean similarity the recording is another piece, below the
 * second it may be one. Measured on choir recordings: 0.79-0.88 for the right
 * score sung through, 0.65-0.75 for wrong ones.
 */
const MIN_SIMILARITY = 0.7
const SURE_SIMILARITY = 0.77
/** Below this share of the score found, too. */
const MIN_COVERAGE = 0.15

/**
 * @typedef {object} SyncPoint
 * @property {number} audioMs time in the recording
 * @property {number} scoreMs the time of the score heard there
 */

/**
 * @typedef {object} Alignment
 * @property {SyncPoint[][]} runs stretches of the recording in order, each a
 *   list of points rising in both times; between two runs the score skips
 * @property {number} semitones how far the recording sounds from the score
 * @property {number} similarity mean similarity along the way, 0..1
 * @property {number} coverage share of the score that the recording holds
 */

/**
 * Chroma of a recording, one frame per FRAME_MS, centred on its time.
 *
 * @param {Float32Array} samples mono
 * @param {number} sampleRate
 * @param {(share: number) => void} [onProgress]
 * @return {Array<?Float32Array>} 36 bins, null where nothing sounds
 */
export function audioChroma(samples, sampleRate, onProgress = () => {}) {
	const fftSize = fftSizeFor(sampleRate)
	const count = Math.floor(((samples.length / sampleRate) * 1000) / FRAME_MS)
	const block = new Float32Array(fftSize)
	const frames = []
	for (let f = 0; f < count; f++) {
		const start = Math.round((((f + 0.5) * FRAME_MS) / 1000) * sampleRate) - fftSize / 2
		for (let i = 0; i < fftSize; i++) {
			block[i] = samples[start + i] ?? 0
		}
		frames.push(chroma36(analyserSpectrum(block, fftSize), sampleRate, fftSize))
		if (f % 200 === 0) {
			onProgress(f / count)
		}
	}
	return frames
}

/**
 * Align a recording with a score.
 *
 * @param {Array<?Float32Array>} c36 from audioChroma()
 * @param {object} score as lib/followInput.js gives it
 * @param {Array<{onMs:number, offMs:number, pitch:number, channel:number}>} score.notes
 * @param {Array<{channels:number[], vocal:boolean}>} score.parts
 * @param {{durationMs:number, measureStartsMs:number[]}} score.options
 * @return {?Alignment} null when there is nothing to compare
 */
export function alignAudio(c36, { notes, parts, options }) {
	const { durationMs, measureStartsMs = [] } = options
	const frames = Math.max(1, Math.ceil(durationMs / FRAME_MS))
	const ensembles = ensemblesOf(parts).map((channels) => {
		const { chroma, silent } = notesToChroma(notes, channels, frames, FRAME_MS)
		return ringing(framesOf(chroma, silent))
	})
	const live = foldAll(c36)
	if (live.every((v) => v === null) || ensembles.every((e) => e.every((v) => v === null))) {
		return null
	}
	const bars = [...new Set([0, ...measureStartsMs])].filter((ms) => ms < durationMs).sort((a, b) => a - b)

	const search = (targetMs, rotation) => findWay(
		coarse(live, targetMs).map((v) => rotate(v, rotation)),
		ensembles.map((e) => coarse(e, targetMs)),
		bars.map((ms) => Math.round(ms / targetMs)),
		targetMs,
	)
	const scale = Math.max(1, Math.sqrt((live.length * frames * (FRAME_MS / WAY_MS) ** 2) / MAX_CELLS))
	let semitones = 0
	let best = Infinity
	for (const rotation of ROTATIONS) {
		const way = search(ROTATION_MS * scale, -rotation)
		// A transposition must earn its place: a piece resembles itself a
		// fifth or a tone away more than one would think.
		const cost = way === null ? Infinity : way.cost * (rotation === 0 ? 0.95 : 1)
		if (cost < best) {
			best = cost
			semitones = rotation
		}
	}
	const targetMs = Math.round((WAY_MS * scale) / FRAME_MS) * FRAME_MS
	const way = search(targetMs, -semitones)
	if (way === null) {
		return null
	}
	const rotated = live.map((v) => v && rotate(v, -semitones))
	const onsets = { live: chromaOnsets(rotated), score: noteOnsets(notes, frames) }
	const runs = way.runs
		.map((run) => refine(run, targetMs, rotated, ensembles, onsets))
		.filter((points) => points.length > 1)
	const covered = runs.reduce((sum, run) => sum + run.at(-1).scoreMs - run[0].scoreMs, 0)
	return { runs, semitones, similarity: way.similarity, coverage: Math.min(1, covered / durationMs) }
}

/**
 * Whether an alignment is worth showing - otherwise the file is another
 * piece, or nothing the ear of this module understands.
 *
 * @param {?Alignment} alignment
 * @return {boolean}
 */
export function isUsable(alignment) {
	return alignment !== null && alignment.runs.length > 0
		&& alignment.similarity >= MIN_SIMILARITY && alignment.coverage >= MIN_COVERAGE
}

/**
 * @param {Alignment} alignment
 * @return {boolean} false when it may well be another piece
 */
export function isSure(alignment) {
	return alignment.similarity >= SURE_SIMILARITY
}

/**
 * All parts together, and - where a score has both - the voices and the
 * accompaniment alone: many recordings are a cappella.
 *
 * @param {Array<{channels:number[], vocal:boolean}>} parts
 * @return {Array<Set<number>>}
 */
function ensemblesOf(parts) {
	const of = (list) => new Set(list.flatMap((p) => p.channels))
	const vocal = parts.filter((p) => p.vocal)
	const other = parts.filter((p) => !p.vocal)
	return vocal.length > 0 && other.length > 0 ? [of(parts), of(vocal), of(other)] : [of(parts)]
}

/**
 * Let the notes of the score ring on after their end, as they do in any
 * room: against notes that stop dead, every chord of the recording seems to
 * last too long, and the way lags behind it.
 *
 * @param {Array<?Float32Array>} frames
 * @return {Array<?Float32Array>}
 */
function ringing(frames) {
	const tail = new Float32Array(12)
	return frames.map((frame) => {
		for (let pc = 0; pc < 12; pc++) {
			tail[pc] = Math.max(frame?.[pc] ?? 0, tail[pc] * RING)
		}
		if (frame === null) {
			return null
		}
		const out = Float32Array.from(tail)
		normalize(out)
		return out
	})
}

/**
 * 36 bins to 12 at the recording's own pitch, which may move.
 *
 * @param {Array<?Float32Array>} c36
 * @return {Array<?Float32Array>}
 */
function foldAll(c36) {
	const cents = pitchCourse(c36)
	return c36.map((frame, f) => {
		if (frame === null) {
			return null
		}
		const x = Math.max(0, Math.min(cents.length - 1, (f + 0.5) / PITCH_FRAMES - 0.5))
		const i = Math.floor(x)
		const here = cents[i] + (x - i) * ((cents[i + 1] ?? cents[i]) - cents[i])
		return fold12(frame, createTuningState({ initialCents: here }), { learn: false }).chroma
	})
}

/**
 * How many cents the recording is off concert pitch, per PITCH_FRAMES.
 *
 * A choir without accompaniment may sink by a semitone within a minute
 * (measured on real recordings). A single moment only tells the offset within
 * a semitone, so the course is chosen for the whole recording at once: near
 * what each moment says, and without leaps. A running estimate loses the
 * thread at the first unclear passage and turns every chord after it into
 * its neighbour.
 *
 * @param {Array<?Float32Array>} c36
 * @return {number[]}
 */
export function pitchCourse(c36) {
	const count = Math.max(1, Math.ceil(c36.length / PITCH_FRAMES))
	const states = Array.from({ length: 2 * PITCH_REACH / PITCH_STEP + 1 }, (_, i) => i * PITCH_STEP - PITCH_REACH)
	const reach = 4
	// It starts within the semitone around concert pitch; what lies beyond
	// is a transposition, and alignAudio() tries those.
	let cost = states.map((cents) => (Math.abs(cents) <= 50 ? 0 : Infinity))
	const from = []
	for (let w = 0; w < count; w++) {
		let x = 0
		let y = 0
		let n = 0
		for (const frame of c36.slice(w * PITCH_FRAMES, (w + 1) * PITCH_FRAMES)) {
			const cents = frame && frameTuningCents(frame)
			if (cents !== null) {
				x += Math.cos((2 * Math.PI * cents) / 100)
				y += Math.sin((2 * Math.PI * cents) / 100)
				n++
			}
		}
		const came = new Int16Array(states.length)
		cost = states.map((cents, i) => {
			let best = Infinity
			for (let j = Math.max(0, i - reach); j <= Math.min(states.length - 1, i + reach); j++) {
				const v = cost[j] + (w === 0 && j !== i ? Infinity : PITCH_INERTIA * (i - j) ** 2)
				if (v < best) {
					best = v
					came[i] = j
				}
			}
			const angle = (2 * Math.PI * cents) / 100
			return best - (n > 0 ? (x * Math.cos(angle) + y * Math.sin(angle)) / n : 0)
		})
		from.push(came)
	}
	let i = cost.indexOf(Math.min(...cost))
	const course = []
	for (let w = count - 1; w >= 0; w--) {
		course.unshift(states[i])
		i = from[w][i]
	}
	return course
}

/**
 * @param {Array<?Float32Array>} frames
 * @param {number} targetMs
 * @return {Float32Array[]}
 */
function coarse(frames, targetMs) {
	return toCens(frames, FRAME_MS, { targetMs, smoothMs: Math.max(1000, targetMs * 2) })
}

/**
 * @param {Float32Array} v
 * @param {number} by semitones upwards
 * @return {Float32Array}
 */
function rotate(v, by) {
	if (by === 0) {
		return v
	}
	const out = new Float32Array(12)
	for (let pc = 0; pc < 12; pc++) {
		out[(((pc + by) % 12) + 12) % 12] = v[pc]
	}
	return out
}

const isSilent = (v) => v === null || v.every((x) => x === 0)

/**
 * How badly an audio frame fits each frame of the score, best ensemble each.
 *
 * @param {Array<?Float32Array>} live
 * @param {Array<Array<?Float32Array>>} ensembles
 * @return {(n: number, m: number) => number} 0..1
 */
function costOf(live, ensembles) {
	const liveSilent = live.map(isSilent)
	const refSilent = ensembles.map((e) => e.map(isSilent))
	return (n, m) => {
		let best = -1
		for (let e = 0; e < ensembles.length; e++) {
			if (!refSilent[e][m]) {
				best = Math.max(best, liveSilent[n] ? 0 : similarity(live[n], ensembles[e][m]))
			}
		}
		if (liveSilent[n]) {
			return best < 0 ? 0 : SILENT_COST
		}
		return best < 0 ? SILENT_COST : 1 - best
	}
}

/**
 * The cheapest way through score and recording. Every cost counts by how far
 * the score moves on, never by the audio: otherwise the way would shorten
 * itself by hurrying through the recording.
 *
 * @param {Float32Array[]} live
 * @param {Float32Array[][]} ensembles
 * @param {number[]} bars first frame of every bar, rising, starting at 0
 * @param {number} frameMs
 * @return {?{runs: Array<Array<{n:number, m:number}>>, cost: number, similarity: number}}
 */
function findWay(live, ensembles, bars, frameMs) {
	const N = live.length
	const M = ensembles[0].length
	if (N < 3 || M < 3) {
		return null
	}
	const cost = costOf(live, ensembles)
	const skipCost = SKIP_COST_MS / frameMs
	const barStart = new Uint8Array(M + 1)
	for (const b of bars) {
		barStart[Math.min(b, M)] = 1
	}
	const isBarEnd = (m) => m === M - 1 || barStart[m + 1] === 1

	// Sound before each audio frame, for what a way leaves unused.
	const sound = new Float64Array(N + 1)
	for (let n = 0; n < N; n++) {
		sound[n + 1] = sound[n] + (isSilent(live[n]) ? 0 : UNUSED_COST)
	}

	const START = 0
	const BOTH = 1
	const SLOW = 2
	const FAST = 3
	const HOLD = 4
	const SKIP = 5
	const step = new Uint8Array(N * M)
	/** Where a skip into (n, m) came from. */
	const skipFrom = new Map()
	let before2 = new Float64Array(M).fill(Infinity)
	let before = new Float64Array(M).fill(Infinity)
	let row = new Float64Array(M)
	let end = { cost: Infinity, n: 0, m: 0 }
	for (let n = 0; n < N; n++) {
		// Cheapest place to skip from, among the bar ends left of m.
		let from = -1
		let fromCost = Infinity
		for (let m = 0; m < M; m++) {
			const c = cost(n, m)
			// Beginning here means having skipped everything before.
			let best = barStart[m] === 1 ? c + sound[n] + (m > 0 ? skipCost + SKIP_RATE * m : 0) : Infinity
			let choice = START
			if (n > 0) {
				if (m > 0 && before[m - 1] + c < best) {
					best = before[m - 1] + c
					choice = BOTH
				}
				if (m > 0 && n > 1 && before2[m - 1] + c < best) {
					best = before2[m - 1] + c
					choice = SLOW
				}
				if (m > 1 && before[m - 2] + 2 * c < best) {
					best = before[m - 2] + 2 * c
					choice = FAST
				}
				if (before[m] + HOLD_COST + c / 2 < best) {
					best = before[m] + HOLD_COST + c / 2
					choice = HOLD
				}
				if (barStart[m] === 1 && from >= 0 && fromCost + skipCost + SKIP_RATE * m + c < best) {
					best = fromCost + skipCost + SKIP_RATE * m + c
					choice = SKIP
					skipFrom.set(n * M + m, from)
				}
				if (isBarEnd(m) && before[m] - SKIP_RATE * m < fromCost) {
					fromCost = before[m] - SKIP_RATE * m
					from = m
				}
			}
			row[m] = best
			step[n * M + m] = choice
			if (isBarEnd(m)) {
				const total = best + sound[N] - sound[n + 1] + (m < M - 1 ? skipCost + SKIP_RATE * (M - 1 - m) : 0)
				if (total < end.cost) {
					end = { cost: total, n, m }
				}
			}
		}
		const free = before2
		before2 = before
		before = row
		row = free
	}
	if (end.cost === Infinity) {
		return null
	}

	const runs = [[]]
	let { n, m } = end
	let fit = 0
	let cells = 0
	for (;;) {
		runs[0].unshift({ n, m })
		fit += 1 - cost(n, m)
		cells++
		const choice = step[n * M + m]
		if (choice === START) {
			break
		}
		if (choice === SKIP) {
			m = skipFrom.get(n * M + m)
			n--
			runs.unshift([])
			continue
		}
		n -= choice === SLOW ? 2 : 1
		m -= choice === HOLD ? 0 : choice === FAST ? 2 : 1
	}
	return { runs, cost: end.cost / M, similarity: fit / cells }
}

/**
 * Where notes begin in the recording: the rise of each pitch class, scaled
 * to its surroundings so that a soft entry counts like a loud one.
 *
 * @param {Array<?Float32Array>} frames
 * @return {Array<?Float32Array>}
 */
function chromaOnsets(frames) {
	const zero = new Float32Array(12)
	return decayed(frames.map((frame, f) => {
		// Around the frame, not before it: the window of a frame is longer than
		// its spacing, and a rise measured backwards shows a beat too late.
		const now = frames[f + 1] ?? frame ?? zero
		const then = frames[f - 1] ?? zero
		return Float32Array.from(now, (v, pc) => Math.max(0, v - then[pc]))
	}))
}

/**
 * Where notes begin in the score, as chromaOnsets() sees them.
 *
 * @param {Array<{onMs:number, pitch:number}>} notes
 * @param {number} frames
 * @return {Array<?Float32Array>}
 */
function noteOnsets(notes, frames) {
	const out = Array.from({ length: frames }, () => new Float32Array(12))
	for (const note of notes) {
		const f = Math.floor(note.onMs / FRAME_MS)
		if (f < frames) {
			out[f][((note.pitch % 12) + 12) % 12] = 1
		}
	}
	return decayed(out)
}

/**
 * An onset stays visible for a few frames, or two that miss each other by
 * one frame would look as wrong as two a second apart.
 *
 * @param {Float32Array[]} onsets
 * @return {Array<?Float32Array>} null where nothing begins
 */
function decayed(onsets) {
	const weights = [1, 0.8, 0.6, 0.4, 0.2]
	return onsets.map((_, f) => {
		const out = new Float32Array(12)
		weights.forEach((w, back) => {
			const frame = onsets[f - back]
			if (frame) {
				for (let pc = 0; pc < 12; pc++) {
					out[pc] = Math.max(out[pc], w * frame[pc])
				}
			}
		})
		return normalize(out) ? out : null
	})
}

/**
 * The fine pass over one run: the same warping in 50 ms frames, close to the
 * way already found, with the note onsets beside the chroma.
 *
 * @param {Array<{n:number, m:number}>} run
 * @param {number} runMs spacing of its frames
 * @param {Array<?Float32Array>} live
 * @param {Array<Array<?Float32Array>>} ensembles
 * @param {{live: Array<?Float32Array>, score: Array<?Float32Array>}} onsets
 * @return {SyncPoint[]}
 */
function refine(run, runMs, live, ensembles, onsets) {
	const ratio = runMs / FRAME_MS
	const first = Math.round(run[0].m * ratio)
	const last = Math.min(ensembles[0].length - 1, Math.round((run.at(-1).m + 1) * ratio) - 1)
	const M = last - first + 1
	if (M < 3) {
		return []
	}
	// Middle of the band per score frame, from the coarse way.
	const middle = new Float64Array(M)
	let i = 0
	for (let k = 0; k < M; k++) {
		const m = (first + k) / ratio
		while (i + 1 < run.length && run[i + 1].m <= m) {
			i++
		}
		const a = run[i]
		const b = run[Math.min(i + 1, run.length - 1)]
		const t = b.m > a.m ? (m - a.m) / (b.m - a.m) : m - a.m
		middle[k] = (a.n + (b.m > a.m ? t * (b.n - a.n) : t)) * ratio
	}
	const half = Math.max(Math.round(BAND_MS / FRAME_MS), Math.round(ratio * 2))
	const width = 2 * half + 1
	const base = (k) => Math.round(middle[k]) - half
	const chromaCost = costOf(live, ensembles)
	const cost = (n, k) => {
		if (n < 0 || n >= live.length) {
			return 1
		}
		const a = onsets.live[n]
		const b = onsets.score[first + k]
		const onset = a === null && b === null ? 0.3 : a === null || b === null ? 0.6 : 1 - similarity(a, b)
		return chromaCost(n, first + k) + onset
	}
	const D = new Float64Array(M * width).fill(Infinity)
	const back = new Int8Array(M * width)
	const at = (k, n) => {
		const j = n - base(k)
		return k < 0 || j < 0 || j >= width ? Infinity : D[k * width + j]
	}
	for (let k = 0; k < M; k++) {
		for (let j = 0; j < width; j++) {
			const n = base(k) + j
			const c = cost(n, k)
			let best = k === 0 ? 0 : Infinity
			let choice = 0
			if (k > 0) {
				// One score frame on: the audio by none, one, two or three.
				// Anything but one costs a little, or the way would flutter
				// wherever a held chord looks the same for a second.
				for (const [moved, extra] of [[1, 0], [2, 0.1], [0, 0.1], [3, 0.3]]) {
					const v = at(k - 1, n - moved) + extra
					if (v < best) {
						best = v
						choice = moved
					}
				}
			}
			D[k * width + j] = best + c
			back[k * width + j] = choice
		}
	}
	let j = 0
	for (let x = 1; x < width; x++) {
		if (D[(M - 1) * width + x] < D[(M - 1) * width + j]) {
			j = x
		}
	}
	const audio = new Float64Array(M)
	let n = base(M - 1) + j
	for (let k = M - 1; k >= 0; k--) {
		audio[k] = n
		n -= back[k * width + Math.max(0, Math.min(width - 1, n - base(k)))]
	}
	return toPoints(audio, first)
}

/**
 * The fine way as points a fixed step apart, each the mean of its
 * surroundings: a cursor on the raw way would stutter by a frame.
 *
 * @param {Float64Array} audio audio frame per score frame
 * @param {number} first score frame of audio[0]
 * @return {SyncPoint[]}
 */
function toPoints(audio, first) {
	const step = POINT_MS / FRAME_MS
	const reach = Math.floor(step / 2)
	const points = []
	for (let k = 0; ; k += step) {
		const c = Math.min(k, audio.length - 1)
		const r = Math.min(reach, c, audio.length - 1 - c)
		let sum = 0
		for (let x = c - r; x <= c + r; x++) {
			sum += audio[x]
		}
		const audioMs = (sum / (2 * r + 1)) * FRAME_MS
		const last = points.at(-1)
		if (!last || audioMs > last.audioMs + 1) {
			points.push({ audioMs: Math.max(0, audioMs), scoreMs: (first + c) * FRAME_MS })
		}
		if (c === audio.length - 1) {
			return points
		}
	}
}
