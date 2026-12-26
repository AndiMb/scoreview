// Part of the microphone score follower (automatic page turning, behind the
// switch `feature_score_follower`): workers/followerWorker.js builds the
// reference from lib/followInput.js.
//
// The reference a microphone follower compares against: what each moment of
// the score should sound like, as chroma - pure, no DOM, no AudioContext.
//
// Built from the notes (lib/midiNotes.js) with a harmonic template, not from
// rendered sound: it needs no SoundFont, works in silent mode and offline,
// and takes milliseconds. Whether a rendered reference follows better is a
// measurement (tools/follow-replay.mjs --reference), not an assumption -
// which is why this module also accepts ready-made chroma frames.
//
// Why ensembles: in rehearsal only part of the score sounds most of the time
// ("tenors alone from bar 40", the pianist plays one part, the choir sings an
// accompanied piece a cappella). Compared against the full score only, those
// passages look wrong. So each frame carries several references - tutti,
// accompaniment only, voices only, each voice alone - and the follower takes
// the one that fits best. An ensemble that is silent at a frame cannot fit
// there: otherwise "tenor alone" would match every tenor rest.

import { normalize, toCens } from './chroma.js'
import { partLine } from './voicePitch.js'

/** Spacing of the reference frames (ms), the same as the live tapping. */
export const FRAME_MS = 50

/**
 * Relative weight of the harmonics 1..6. The seventh is left out: it lies a
 * third of a semitone below its pitch class and would smear the chroma.
 */
export const DEFAULT_HARMONICS = Object.freeze([1, 0.6, 0.4, 0.3, 0.2, 0.15])

/** Never more ensembles than this - each one costs a comparison per frame. */
export const MAX_ENSEMBLES = 8

/** GM programs 52-54: choir aahs, voice oohs, synth voice. */
const VOCAL_PROGRAMS = new Set([52, 53, 54])
/** MuseScore instrument ids of voices (instruments.xml). */
const VOCAL_IDS = /^(soprano|mezzo-soprano|alto|contralto|countertenor|tenor|baritone|bass|voice|.*-voice|.*-voices|choir.*|women|men|boy-soprano)$/

/**
 * Parts of a score as the follower needs them: which channels belong
 * together, and whether a part is sung.
 *
 * Sung means: the part has lyrics, a vocal GM program, or a voice instrument
 * id. Lyrics come first because MuseScore choir templates often keep the
 * "grand-piano" id with program 52 (seen in lyrics-test.mscz).
 *
 * @param {Array<{channel:number, partId:?string, name:string}>} mixerChannels from lib/mixerLayout.js
 * @param {Array<{id:string, name?:string, program?:number, instrumentId?:string, lyricCount?:number}>} metaParts meta.json parts
 * @return {Array<{id:string, label:string, channels:number[], vocal:boolean}>}
 */
export function followParts(mixerChannels, metaParts) {
	const byId = new Map((metaParts ?? []).map((part) => [String(part.id), part]))
	const result = []
	for (const channel of mixerChannels ?? []) {
		// Chord symbols are no part to follow: nobody sings or plays them.
		if (channel.harmonyOf !== undefined) {
			continue
		}
		const id = String(channel.partId ?? `ch${channel.channel}`)
		let entry = result.find((p) => p.id === id)
		if (!entry) {
			const part = byId.get(id)
			entry = {
				id,
				label: part?.name || channel.name || id,
				channels: [],
				vocal: isVocal(part),
			}
			result.push(entry)
		}
		if (!entry.channels.includes(channel.channel)) {
			entry.channels.push(channel.channel)
		}
	}
	return result
}

/**
 * @param {?object} part meta.json part
 * @return {boolean}
 */
export function isVocal(part) {
	if (!part) {
		return false
	}
	if (Number(part.lyricCount) > 0) {
		return true
	}
	if (VOCAL_PROGRAMS.has(Number(part.program))) {
		return true
	}
	return VOCAL_IDS.test(String(part.instrumentId ?? ''))
}

/**
 * The sung lines, for the singer's own voice (lib/voicePitch.js): one per
 * sung part - every part if none is sung - and which of them the singer
 * said is theirs ("my part"). Only a starting guess: the warp checks which
 * line the voice it hears actually lies on (lib/onlineWarp.js).
 *
 * @param {Array<{onMs:number, offMs:number, pitch:number, channel:number}>} notes
 * @param {Array<{id:string, label:string, channels:number[], vocal:boolean}>} parts
 * @param {number} frames
 * @param {number} frameMs
 * @param {?string} [voicePart] id of the singer's part
 * @return {{voices: Array<{id:string, label:string, line:Float32Array}>, voicePreferred: number}}
 */
export function voicesOf(notes, parts, frames, frameMs, voicePart = null) {
	const sung = parts.some((p) => p.vocal) ? parts.filter((p) => p.vocal) : parts
	const voices = sung.map((p) => ({ id: p.id, label: p.label, line: partLine(notes, p.channels, frames, frameMs) }))
	return { voices, voicePreferred: voices.findIndex((v) => v.id === voicePart) }
}

/**
 * Which ensembles a score gets. Tutti always; accompaniment and voices only
 * if both kinds exist; each voice alone if there are at least two. Above
 * MAX_ENSEMBLES, neighbouring voices are paired (S1/S2 → S) - a divided
 * section is rehearsed together far more often than one half alone.
 *
 * @param {Array<{id:string, label:string, channels:number[], vocal:boolean}>} parts
 * @return {Array<{id:string, label:string, channels:number[]}>}
 */
export function planEnsembles(parts) {
	const all = parts.flatMap((p) => p.channels)
	const vocal = parts.filter((p) => p.vocal)
	const instrumental = parts.filter((p) => !p.vocal)
	const ensembles = [{ id: 'tutti', label: 'tutti', channels: all }]
	if (vocal.length > 0 && instrumental.length > 0) {
		ensembles.push({ id: 'accompaniment', label: 'accompaniment', channels: instrumental.flatMap((p) => p.channels) })
		ensembles.push({ id: 'voices', label: 'voices', channels: vocal.flatMap((p) => p.channels) })
	}
	if (vocal.length >= 2) {
		let singles = vocal.map((p) => ({ id: `part:${p.id}`, label: p.label, channels: [...p.channels] }))
		while (ensembles.length + singles.length > MAX_ENSEMBLES && singles.length > 1) {
			const paired = []
			for (let i = 0; i < singles.length; i += 2) {
				const a = singles[i]
				const b = singles[i + 1]
				paired.push(b
					? { id: `${a.id}+${b.id}`, label: `${a.label}+${b.label}`, channels: [...a.channels, ...b.channels] }
					: a)
			}
			singles = paired
		}
		ensembles.push(...singles.slice(0, MAX_ENSEMBLES - ensembles.length))
	}
	return ensembles
}

/**
 * Chroma frames of a set of notes, by a harmonic template.
 *
 * @param {Array<{onMs:number, offMs:number, pitch:number, channel:number}>} notes
 * @param {Set<number>} channels which notes to take
 * @param {number} frames number of frames
 * @param {number} frameMs
 * @param {readonly number[]} harmonics
 * @return {{chroma: Float32Array, silent: Uint8Array}} chroma is frames*12, each frame L2-normalised
 */
export function notesToChroma(notes, channels, frames, frameMs, harmonics = DEFAULT_HARMONICS) {
	const chroma = new Float32Array(frames * 12)
	const classes = harmonics.map((_, h) => Math.round(12 * Math.log2(h + 1)))
	for (const note of notes) {
		if (!channels.has(note.channel)) {
			continue
		}
		const first = Math.max(0, Math.floor(note.onMs / frameMs))
		const last = Math.min(frames - 1, Math.floor((note.offMs - 1e-6) / frameMs))
		for (let f = first; f <= last; f++) {
			// Partial frames count by their share, so a short note at the
			// edge of a frame does not weigh as much as a held one.
			const start = Math.max(note.onMs, f * frameMs)
			const end = Math.min(note.offMs, (f + 1) * frameMs)
			const share = Math.max(0, end - start) / frameMs
			for (let h = 0; h < harmonics.length; h++) {
				const pc = (((note.pitch + classes[h]) % 12) + 12) % 12
				chroma[f * 12 + pc] += share * harmonics[h]
			}
		}
	}
	const silent = new Uint8Array(frames)
	for (let f = 0; f < frames; f++) {
		const frame = chroma.subarray(f * 12, f * 12 + 12)
		if (!normalize(frame)) {
			silent[f] = 1
		}
	}
	return { chroma, silent }
}

/**
 * @typedef {object} FollowReference
 * @property {number} frameMs spacing of the reference frames
 * @property {number} frames number of reference frames
 * @property {number} durationMs length of the score
 * @property {Array<{id:string, label:string, chroma:Float32Array, silent:Uint8Array}>} ensembles chroma (frames*12) and silence per ensemble
 * @property {number} censMs spacing of the CENS frames
 * @property {Array<Float32Array[]>} cens per ensemble, one 12-vector per CENS frame
 */

/**
 * Build the reference of a score.
 *
 * @param {Array<{onMs:number, offMs:number, pitch:number, channel:number}>} notes
 * @param {Array<{id:string, label:string, channels:number[], vocal:boolean}>} parts from followParts()
 * @param {object} [options]
 * @param {number} [options.durationMs] defaults to the end of the last note
 * @param {number} [options.frameMs]
 * @param {readonly number[]} [options.harmonics]
 * @param {number} [options.censMs]
 * @param {number} [options.censSmoothMs]
 * @return {FollowReference}
 */
export function buildFollowReference(notes, parts, options = {}) {
	const {
		frameMs = FRAME_MS,
		harmonics = DEFAULT_HARMONICS,
		censMs = 200,
		censSmoothMs = 1000,
	} = options
	const durationMs = options.durationMs ?? notes.reduce((max, n) => Math.max(max, n.offMs), 0)
	const frames = Math.max(1, Math.ceil(durationMs / frameMs))
	const ensembles = planEnsembles(parts).map((ensemble) => ({
		id: ensemble.id,
		label: ensemble.label,
		...notesToChroma(notes, new Set(ensemble.channels), frames, frameMs, harmonics),
	}))
	const cens = ensembles.map(({ chroma, silent }) => toCens(
		framesOf(chroma, silent),
		frameMs,
		{ targetMs: censMs, smoothMs: censSmoothMs },
	))
	return {
		frameMs,
		frames,
		durationMs,
		ensembles,
		...voicesOf(notes, parts, frames, frameMs, options.voicePart),
		censMs,
		cens,
	}
}

/**
 * Split flat chroma back into per-frame views (null where silent).
 *
 * @param {Float32Array} chroma
 * @param {Uint8Array} silent
 * @return {Array<?Float32Array>}
 */
export function framesOf(chroma, silent) {
	const result = []
	for (let f = 0; f < silent.length; f++) {
		result.push(silent[f] ? null : chroma.subarray(f * 12, f * 12 + 12))
	}
	return result
}
