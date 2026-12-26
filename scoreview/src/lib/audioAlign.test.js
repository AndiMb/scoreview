import { describe, expect, it } from 'vitest'
import { generatePiece } from '../../tools/follow/piece.mjs'
import { renderPerformance, truthAt } from '../../tools/follow/synth.mjs'
import { alignAudio, audioChroma, isSure, isUsable, pitchCourse } from './audioAlign.js'
import { createAudioMap } from './audioMap.js'

const piece = generatePiece()
const input = {
	notes: piece.notes,
	parts: piece.parts,
	options: { durationMs: piece.durationMs, measureStartsMs: piece.measureStartsMs },
}

function perform(script, options = {}, of = piece) {
	const performance = renderPerformance(of.notes, script, { sampleRate: 11025, seed: 3, ...options })
	const c36 = audioChroma(performance.samples, performance.sampleRate)
	return { ...performance, c36, alignment: alignAudio(c36, input) }
}

/** Share of the sung time whose place is found within `ms`. */
function shareWithin({ alignment, truth, samples, sampleRate }, ms) {
	const map = createAudioMap(alignment.runs)
	let sung = 0
	let right = 0
	for (let at = 0; at < (samples.length / sampleRate) * 1000; at += 200) {
		const want = truthAt(truth, at)
		if (want !== null) {
			sung++
			right += Math.abs(map.toScore(at) - want) <= ms ? 1 : 0
		}
	}
	return right / sung
}

// Rendering and comparing a minute or so of sound takes seconds on a busy machine.
describe('alignAudio', { timeout: 60_000 }, () => {
	const all = { type: 'play', fromMs: 0, toMs: piece.durationMs }
	const barAt = (share) => piece.measureStartsMs[Math.floor(piece.measureStartsMs.length * share)]

	it('finds the way through rubato, with talk before and after', () => {
		const result = perform([{ type: 'speech', durMs: 6000 }, { ...all, rate: 0.9, wobble: 0.12 }, { type: 'speech', durMs: 5000 }])
		expect(isUsable(result.alignment)).toBe(true)
		expect(isSure(result.alignment)).toBe(true)
		expect(shareWithin(result, 500)).toBeGreaterThan(0.95)
	})

	it('follows a choir that sinks by more than a semitone', () => {
		const result = perform([all], { driftCents: -130 })
		expect(result.alignment.semitones).toBe(0)
		expect(shareWithin(result, 500)).toBeGreaterThan(0.95)
		const course = pitchCourse(result.c36)
		expect(course.at(-1)).toBeLessThan(-100)
	})

	it('recognises a transposed performance', () => {
		const result = perform([all], { tuningCents: -200 })
		expect(result.alignment.semitones).toBe(-2)
		expect(shareWithin(result, 500)).toBeGreaterThan(0.95)
	})

	it('skips what the recording leaves out', () => {
		const result = perform([{ ...all, toMs: barAt(0.35) }, { ...all, fromMs: barAt(0.7) }])
		expect(result.alignment.coverage).toBeLessThan(0.9)
		expect(shareWithin(result, 1000)).toBeGreaterThan(0.85)
	})

	it('has no answer for silence', () => {
		expect(alignAudio(new Array(400).fill(null), input)).toBeNull()
		expect(isUsable(null)).toBe(false)
	})

	it('does not take another piece for this one without a warning', () => {
		// The same rhythm in another harmony: a second piece from the
		// generator would share its key and its few chords.
		const other = { ...piece, notes: piece.notes.map((n) => ({ ...n, pitch: 127 - n.pitch + (Math.floor(n.onMs / 5000) % 3) })) }
		const { alignment } = perform([all], {}, other)
		expect(isUsable(alignment) && isSure(alignment)).toBe(false)
	})
})
