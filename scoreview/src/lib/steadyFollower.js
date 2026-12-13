// Experimental, behind the switch `feature_score_follower`: the microphone
// follower the viewer runs (workers/followerWorker.js), and the one
// tools/follow/replay.mjs measures as `follower: 'steady'`.
//
// Features in, place in the score out - pure, no DOM, no AudioContext, no
// clock of its own. Built for a choir singing through, where a singer must
// be able to rely on the page:
//
// - The place only moves steadily along the playing order. There is no
//   search across the piece: what is heard is matched in a band around the
//   current place (lib/onlineWarp.js) and nowhere else. A place far away
//   that happens to sound alike - the same phrase in another verse - cannot
//   be taken; lib/scoreFollower.js searched for it once a second and leapt.
// - It reckons in time, not in taps. A phone's main thread taps late or not
//   at all while the page renders and scrolls. Measured on phone recordings
//   with every fifth tap missing: counting each tap as 50 ms, bars within
//   one bar fell from 99.9 to 60 % and the place leapt (bar 18 to 45).
// - Where the path has fallen out of its band - behind, on a busy phone -
//   the last seconds are compared with the score a few bars either side,
//   once a second, and the path is laid where they clearly fit better,
//   twice in a row. The display catches up at a bounded pace or waits.
// - Sound that fits nothing nearby does not stop the display: it runs on at
//   the last tempo and keeps turning, as someone turning pages for a choir
//   would - but no longer than it has followed before and `coastMaxMs` at
//   most. Then it stands and asks for a tap.
//
// States:
// - `searching`: no place yet. Only a tap gives one.
// - `following`: the sound matches near the place.
// - `coasting`: sound that fits nothing nearby; the display runs on.
// - `holding`: ran on for too long; the display stands until the sound
//   matches near it again or the singer taps.
// - `paused`: nobody sings (or not yet, after a tap); the display stands
//   and goes on when the singing does, near where it stopped.
//
// The displayed time never moves back except by a tap: where the display is
// ahead of the sound, it waits.

import { createTuningState, fold12, onsetFlux } from './chroma.js'
import { buildQuery, searchReference } from './globalSearch.js'
import { createLevelGate } from './listenGates.js'
import { clamp } from './numeric.js'
import { createOnlineWarp } from './onlineWarp.js'
import { clearVoiceMidi } from './voicePitch.js'

/**
 * @typedef {object} SteadyState
 * @property {'searching'|'following'|'coasting'|'holding'|'paused'} phase see the states above
 * @property {?number} confirmedMs the last place the sound matched, in score time
 * @property {number} tempoRatio performance tempo relative to the score
 * @property {number} confidence 0..1, running mean of the match
 * @property {number} evidence share of matched taps in the last second
 * @property {?string} ensemble which ensemble fits best (display only)
 * @property {?string} voice the part whose line the heard voice lies on, once known
 * @property {number} tuningCents running tuning estimate
 * @property {boolean} matched this tap matched the score
 * @property {boolean} jumped the singer set the place since the last tap
 * @property {boolean} running whether the displayed time moves by itself
 */

const DEFAULTS = Object.freeze({
	// Analysis window of the taps: what a tap heard lies half a window back.
	windowMs: 170,
	// Unfitting sound for this long: coasting.
	coastAfterMs: 1000,
	// Running on without a match, at most.
	coastMaxMs: 8000,
	// Followed for less than this, running on is not earned: talk after a
	// tap is waiting for the singing, not a lost place.
	minFollowedMs: 1500,
	// Unexpected silence for this long: paused.
	pauseAfterMs: 2000,
	// A breath: the display runs through this much unexpected silence.
	breathMs: 600,
	// While coasting, the band is laid around the displayed place this often.
	reanchorEveryMs: 1000,
	// Share of matched taps in the last second that counts as singing heard,
	// and for how long it must have held.
	engageEvidence: 0.6,
	engageAfterMs: 400,
	// The correction nearby: how often, over how much sound, how far either
	// side of the place, and what a better place must show - a match,
	// clearly better than here, further away than the band reaches by
	// itself, and the same place three times in a row. Measured on phone
	// recordings with the main thread stalled 0.3 s every 2 s: bars within
	// one bar 93.4 -> 99.8 %. With two in a row or an advantage of 0.03 it
	// took wrong places on complete taps (99.7 -> 95.6 %, three wrong turns);
	// a match of 0.8, as the search across the piece asks for, never came
	// (0.65-0.71 at the true place on those recordings).
	nearbyEveryMs: 1000,
	queryMs: 4000,
	nearbyMs: 10000,
	nearbyScore: 0.6,
	nearbyAdvantage: 0.04,
	nearbyMinMs: 1500,
	agreeMs: 1500,
	nearbyAgree: 3,
	// A gap between taps longer than this is not bridged frame by frame.
	maxGapMs: 3000,
	tempoBounds: [0.5, 2],
	// Share of the gap to the confirmed place closed per second, and the
	// most the display may catch up in one tap.
	pullPerSecond: 4,
	catchUpMaxMs: 300,
})

/**
 * @param {import('./followRef.js').FollowReference} reference
 * @param {object} [options] the values of DEFAULTS, plus:
 * @param {object} [options.time] `leadMs`: how far ahead of the confirmed place to show
 * @param {object} [options.warp] options of lib/onlineWarp.js
 * @param {object} [options.gate] options of lib/listenGates.js createLevelGate
 * @return {object}
 */
export function createSteadyFollower(reference, options = {}) {
	const o = { ...DEFAULTS, ...options }
	const leadMs = Math.max(0, options.time?.leadMs ?? 0)
	const frameMs = reference.frameMs
	const endMs = reference.frames * frameMs
	const warp = createOnlineWarp(reference, options.warp)
	const gate = createLevelGate(options.gate)
	const tuning = createTuningState()
	const bandFrames = options.warp?.bandFrames ?? 60

	let phase = 'searching'
	// The displayed time: `shown` at `shownAt`, moving at `tempo` while `running`.
	let shown = null
	let shownAt = null
	let running = false
	let tempo = 1
	let confirmedMs = null
	let confidence = 0
	let ensemble = null
	let voicePart = null
	let lastAt = null
	// Time since the last tap not yet counted as a frame, in frames.
	let frameRest = 0
	// The display is ahead of the sound and waits for it.
	let waiting = false
	// How long the sound has been followed without a break, for the coasting budget.
	let followedMs = 0
	let unmatchedSince = null
	let silentSince = null
	let coastSince = null
	let coastBudgetMs = 0
	let reanchoredAt = null
	// Taps of the last second: {atMs, matched}.
	const recent = []
	let evidenceSince = null
	let jumped = false
	let previousDb = null
	// The last seconds of chroma, one entry per reference frame of time.
	const history = []
	const historyLength = Math.round(o.queryMs / frameMs)
	let checkedAt = -Infinity
	// A better place nearby, seen `count` times in a row: {endMs, atMs, count}.
	let pending = null
	let relaidAt = -Infinity
	let last = null

	/**
	 * The singer set the place. It wins in every state; the display waits
	 * there until singing is heard.
	 *
	 * @param {number} scoreMs
	 * @param {number} atMs
	 */
	function anchor(scoreMs, atMs) {
		warp.anchor(scoreMs / frameMs)
		shown = clamp(scoreMs, 0, endMs)
		shownAt = atMs
		running = false
		confirmedMs = scoreMs
		phase = 'following'
		followedMs = 0
		unmatchedSince = null
		silentSince = null
		coastSince = null
		recent.length = 0
		evidenceSince = null
		// What was heard before belongs to another place.
		history.length = 0
		pending = null
		jumped = true
		lastAt = atMs
		frameRest = 0
		waiting = false
	}

	/**
	 * One tap of features.
	 *
	 * @param {{c36: ?Float32Array, levelDb: number, voice?: ?object}} frame voice: lib/voicePitch.js
	 * @param {number} atMs time of the tap (end of the analysis window)
	 * @return {SteadyState}
	 */
	function step(frame, atMs) {
		const audible = !!frame.c36 && gate.accept(frame.levelDb, atMs)
		const chroma = audible ? fold12(frame.c36, tuning, { learn: false }).chroma : null
		let onset = null
		if (chroma) {
			const flux = onsetFlux(previousDb, chroma, frame.levelDb)
			previousDb = flux.db
			onset = flux.flux ? { flux: flux.flux, strength: flux.strength } : null
		} else {
			previousDb = null
		}
		let matched = false
		if (phase !== 'searching') {
			const passedMs = Math.max(0, atMs - (lastAt ?? atMs))
			const before = shown
			runOn(atMs)
			const heard = chroma ? clearVoiceMidi(frame.voice) : null
			const voice = heard === null ? null : heard - tuning.cents / 100
			// Taps rarely come a whole number of frames apart: the rest is
			// carried, or a timer stretched to 74 ms would count as one
			// frame every time and the tempo would read 1.5.
			const exact = Math.min(passedMs, o.maxGapMs) / frameMs + frameRest
			const frames = clamp(Math.round(exact), 1, Math.round(o.maxGapMs / frameMs))
			frameRest = clamp(exact - frames, -1, 1)
			remember(chroma, frames)
			const result = warp.step(chroma, onset, voice, frames)
			matched = result.matched
			note(matched, atMs)
			if (matched) {
				onMatch(frame, result, atMs, passedMs, before)
			} else if (audible) {
				onUnfitting(atMs)
			} else {
				onSilence(atMs, result.position)
			}
			if (atMs - checkedAt >= o.nearbyEveryMs && phase !== 'paused') {
				checkedAt = atMs
				lookNearby(atMs)
			}
			lastAt = atMs
		}
		last = {
			phase,
			confirmedMs,
			tempoRatio: tempo,
			confidence,
			evidence: evidence(),
			ensemble,
			voice: voicePart,
			tuningCents: tuning.cents,
			matched,
			jumped,
			// Nor past the end: within the last frame there is nothing to
			// run on to, and whoever draws between two taps would overrun.
			running: running && !waiting && shown < endMs - frameMs,
		}
		jumped = false
		return last
	}

	/**
	 * Move the displayed time on to `atMs`.
	 *
	 * @param {number} atMs
	 */
	function runOn(atMs) {
		if (running) {
			// Not through a stall: a page that slept for half a minute has
			// heard nothing of it, and the path is not moved on either.
			shown = Math.min(endMs, shown + clamp(atMs - shownAt, 0, o.maxGapMs) * tempo)
		}
		shownAt = atMs
	}

	function onMatch(frame, result, atMs, passedMs, before) {
		fold12(frame.c36, tuning, { learn: true })
		gate.noteMusic(frame.levelDb)
		tempo = clamp(warp.tempoRatio(), o.tempoBounds[0], o.tempoBounds[1])
		// The window ends at the tap; what it heard lies half a window back.
		confirmedMs = (result.position + 0.5) * frameMs + (o.windowMs / 2) * tempo
		confidence += 0.1 * (result.similarity - confidence)
		ensemble = result.ensemble
		if (result.voice) {
			voicePart = result.voice
		}
		unmatchedSince = null
		silentSince = null
		if (!heardSinging(atMs)) {
			return
		}
		if (phase !== 'following' || !running) {
			if (phase !== 'coasting' && phase !== 'following') {
				followedMs = 0
			}
			phase = 'following'
			running = true
		} else {
			followedMs += passedMs
		}
		// Towards the confirmed place: ahead by catching up a little per
		// tap, behind by waiting - never back.
		const gap = Math.min(endMs, confirmedMs + leadMs * tempo) - shown
		const share = 1 - Math.exp(-o.pullPerSecond * Math.max(passedMs, frameMs) / 1000)
		shown = gap >= 0
			? shown + Math.min(gap * share, o.catchUpMaxMs)
			: Math.max(before, shown + gap * share)
		// Held back to where it stood: whoever draws between two taps must
		// not run it on.
		waiting = gap < 0 && shown === before
	}

	function onUnfitting(atMs) {
		silentSince = null
		unmatchedSince ??= atMs
		confidence *= 0.98
		if (phase === 'following' && atMs - unmatchedSince >= o.coastAfterMs) {
			if (!running || followedMs < o.minFollowedMs) {
				pause()
				return
			}
			phase = 'coasting'
			waiting = false
			coastSince = atMs
			coastBudgetMs = Math.min(o.coastMaxMs, followedMs)
			reanchoredAt = atMs
		}
		if (phase === 'coasting') {
			if (atMs - coastSince >= coastBudgetMs) {
				phase = 'holding'
				running = false
			} else if (atMs - reanchoredAt >= o.reanchorEveryMs && atMs - relaidAt >= 3 * o.reanchorEveryMs) {
				// The path stood where the match ended; the choir did not.
				reanchoredAt = atMs
				warp.anchor((shown - leadMs * tempo) / frameMs, bandFrames)
			}
		}
	}

	function onSilence(atMs, position) {
		// A pause is no evidence against the place.
		unmatchedSince = null
		if (position !== null && reference.ensembles.every((e) => e.silent[position])) {
			// A rest of everyone is written there: the display counts through it.
			silentSince = null
			return
		}
		silentSince ??= atMs
		if (atMs - silentSince >= o.breathMs) {
			running = false
		}
		if ((phase === 'following' || phase === 'coasting') && atMs - silentSince >= o.pauseAfterMs) {
			pause()
		}
	}

	/**
	 * The chroma of this tap for every frame of time since the last one: a
	 * short gap heard the same sound (the analysis window is longer), a
	 * long one is unknown.
	 *
	 * @param {?Float32Array} chroma
	 * @param {number} frames
	 */
	function remember(chroma, frames) {
		for (let k = 0; k < frames; k++) {
			history.push(frames <= 4 || k === frames - 1 ? chroma : null)
		}
		while (history.length > historyLength) {
			history.shift()
		}
	}

	/**
	 * Lay the path where the last seconds fit clearly better, a few bars
	 * either side at most.
	 *
	 * @param {number} atMs
	 */
	function lookNearby(atMs) {
		const query = history.length >= historyLength ? buildQuery(history, frameMs, reference.censMs) : null
		const here = (warp.position() + 0.5) * frameMs
		const result = query ? searchReference(reference, query, { range: [here - o.nearbyMs, here + o.nearbyMs] }) : null
		const best = result?.best
		if (!best || Math.abs(best.endMs - here) <= o.nearbyMinMs
			|| best.raw < o.nearbyScore || best.raw - result.scoreAt(here) < o.nearbyAdvantage) {
			pending = null
			return
		}
		const agrees = pending && Math.abs(best.endMs - (pending.endMs + (atMs - pending.atMs) * best.rate)) <= o.agreeMs
		pending = { endMs: best.endMs, atMs, count: agrees ? pending.count + 1 : 1 }
		if (pending.count >= o.nearbyAgree) {
			warp.anchor(best.endMs / frameMs)
			relaidAt = atMs
			pending = null
		}
	}

	function pause() {
		phase = 'paused'
		running = false
		followedMs = 0
	}

	function note(matched, atMs) {
		recent.push({ atMs, matched })
		while (recent.length && recent[0].atMs <= atMs - 1000) {
			recent.shift()
		}
		if (evidence() >= o.engageEvidence) {
			evidenceSince ??= atMs
		} else {
			evidenceSince = null
		}
	}

	function evidence() {
		return recent.filter((r) => r.matched).length / Math.max(1, recent.length)
	}

	/**
	 * Whether what matches is singing rather than a stray frame: single
	 * frames of speech match the score by chance.
	 *
	 * @param {number} atMs
	 * @return {boolean}
	 */
	function heardSinging(atMs) {
		return evidenceSince !== null && atMs - evidenceSince >= o.engageAfterMs
	}

	/**
	 * @param {number} nowMs
	 * @return {?number} the displayed score time
	 */
	function shownMs(nowMs) {
		if (shown === null) {
			return null
		}
		return running && !waiting ? Math.min(endMs, shown + clamp(nowMs - shownAt, 0, o.maxGapMs) * tempo) : shown
	}

	return {
		anchor,
		// The place is never looked for on the page: kept for the callers
		// that tell lib/scoreFollower.js what is on screen.
		setView: () => {},
		step,
		shownMs,
		state: () => last,
	}
}
