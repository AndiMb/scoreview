// What the display shows while the microphone follower leads (the worker
// workers/followerWorker.js runs it) - pure, no DOM.
//
// Cursor, scrolling and system band hang on one time. It is the follower's
// place, moved ahead to the next system where the singer already needs it:
// in a rest of the singer's own part (lib/voiceTurns.js) and shortly before
// every system ends (lib/turnAhead.js). Why per system in every layout: the
// view moves by systems everywhere - the pages scroll to the system being
// sung, the band shows it.

import { snapAhead } from './turnAhead.js'
import { snapToTurn, voiceTurnWindows } from './voiceTurns.js'

/**
 * @param {object} input
 * @param {{frameMs: number, voices?: Array<{id: string, line: Float32Array}>}} input.reference lib/followRef.js
 * @param {number[]} input.systemStartsMs start of each system in score time, ascending
 * @param {number[]} input.barStartsMs ascending
 * @return {object}
 */
export function createFollowDisplay({ reference, systemStartsMs, barStartsMs }) {
	const boundariesMs = systemStartsMs.slice(1)
	// Turn windows per part, built when the heard voice first lies on its line.
	const voiceWindows = new Map()
	let lead = 'normal'
	// A place tapped inside a turn window: the singer wants to see that
	// place, so the boundary it belongs to is not turned to ahead of time.
	let tappedBeforeMs = null
	// The furthest time shown since the last tap. The display never goes
	// back by itself: a breath after the turn (the follower's display stands,
	// its place lies before the boundary again) would turn the page back and,
	// with the next note, forward again.
	let furthestMs = null

	const ahead = (ms, tempoRatio) => snapAhead({ boundariesMs, barStartsMs, ms, tempoRatio, lead })

	/**
	 * @param {string} value one of lib/turnAhead.js TURN_LEADS
	 */
	function setLead(value) {
		lead = value
	}

	/**
	 * The singer set the place.
	 *
	 * @param {number} scoreMs
	 */
	function anchor(scoreMs) {
		const snapped = ahead(scoreMs, 1)
		tappedBeforeMs = snapped !== scoreMs ? snapped : null
		furthestMs = null
	}

	/**
	 * @param {{phase: string, tempoRatio: number, running?: boolean, voice?: ?string}} state of the follower
	 * @param {?number} placeMs the follower's displayed time
	 * @return {{shownMs: ?number, snapped: boolean}} snapped: the display must not run on from there by itself
	 */
	function shown(state, placeMs) {
		if (!Number.isFinite(placeMs)) {
			return { shownMs: placeMs ?? null, snapped: false }
		}
		const moving = (state.phase === 'following' || state.phase === 'coasting') && state.running !== false
		if (!moving) {
			return { shownMs: keep(placeMs), snapped: true }
		}
		if (tappedBeforeMs !== null) {
			if (placeMs < tappedBeforeMs) {
				return { shownMs: keep(placeMs), snapped: false }
			}
			tappedBeforeMs = null
		}
		let shownMs = placeMs
		if (state.phase === 'following' && state.voice) {
			if (!voiceWindows.has(state.voice)) {
				const line = reference.voices?.find((v) => v.id === state.voice)?.line
				voiceWindows.set(state.voice, line ? voiceTurnWindows(line, reference.frameMs, systemStartsMs) : [])
			}
			shownMs = snapToTurn(voiceWindows.get(state.voice), shownMs)
		}
		shownMs = keep(Math.max(shownMs, ahead(placeMs, state.tempoRatio || 1)))
		return { shownMs, snapped: shownMs !== placeMs }
	}

	function keep(ms) {
		furthestMs = furthestMs === null ? ms : Math.max(furthestMs, ms)
		return furthestMs
	}

	return { setLead, anchor, shown }
}
