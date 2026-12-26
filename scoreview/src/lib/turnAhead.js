// Turning ahead of the music, for the microphone follower - pure, no DOM.
//
// A singer reads ahead: the next notes, and above all the next words, must
// be on screen before the old ones are sung out. The display hangs on one
// time (usePlayback.followTime), so shortly before the view changes - the
// page ends, the system band moves on - that time is set to the boundary,
// and cursor, scrolling and band show what comes next.
//
// From when: the start of the last bar before the boundary - that bar is in
// the singer's head once it has begun - but at least two seconds of real
// time, since in a fast piece a bar is over before the eye has moved. Never
// more than six seconds: a long bar is still being read. And never before
// the middle of what is on screen: with a bar or two per system (phone
// format) the window would otherwise cover the whole system, and the display
// would stay one system ahead of the singing throughout.

import { upperBound } from './numeric.js'

/** How early: the middle of the last bar, its start, or the bar before. */
export const TURN_LEADS = Object.freeze(['short', 'normal', 'early'])

const RULES = Object.freeze({
	short: { bars: 0.5, minMs: 1000, maxMs: 3000 },
	normal: { bars: 1, minMs: 2000, maxMs: 6000 },
	early: { bars: 2, minMs: 4000, maxMs: 8000 },
})

/**
 * The score time from which the display shows what follows a boundary.
 *
 * @param {object} input
 * @param {number} input.boundaryMs where the view changes, in score time
 * @param {number[]} input.barStartsMs ascending
 * @param {number} [input.tempoRatio] performance tempo relative to the score: real seconds are that much score time
 * @param {string} [input.lead] one of TURN_LEADS
 * @param {number} [input.previousBoundaryMs] where the current view began; its first half always stays on screen
 * @return {number}
 */
export function turnAheadFromMs({ boundaryMs, barStartsMs, tempoRatio = 1, lead = 'normal', previousBoundaryMs = 0 }) {
	const rule = RULES[lead] ?? RULES.normal
	// Index of the last bar that starts before the boundary.
	let last = -1
	for (let i = 0; i < barStartsMs.length && barStartsMs[i] < boundaryMs; i++) {
		last = i
	}
	let byBar = boundaryMs
	if (last >= 0) {
		byBar = rule.bars < 1
			? barStartsMs[last] + (boundaryMs - barStartsMs[last]) * (1 - rule.bars)
			: barStartsMs[Math.max(0, last - (rule.bars - 1))]
	}
	const from = Math.max(Math.min(byBar, boundaryMs - rule.minMs * tempoRatio), boundaryMs - rule.maxMs * tempoRatio)
	return Math.min(boundaryMs, Math.max(from, (previousBoundaryMs + boundaryMs) / 2))
}

/**
 * The time to show: the boundary ahead inside its window, the time itself
 * elsewhere.
 *
 * @param {object} input
 * @param {number[]} input.boundariesMs where the view changes, ascending, without the start of the piece
 * @param {number[]} input.barStartsMs ascending
 * @param {?number} input.ms displayed score time
 * @param {number} [input.tempoRatio]
 * @param {string} [input.lead] one of TURN_LEADS
 * @return {?number}
 */
export function snapAhead({ boundariesMs, barStartsMs, ms, tempoRatio = 1, lead = 'normal' }) {
	if (!Number.isFinite(ms)) {
		return ms
	}
	// The first boundary after `ms`.
	const next = upperBound(boundariesMs, ms)
	if (next >= boundariesMs.length) {
		return ms
	}
	const boundaryMs = boundariesMs[next]
	const fromMs = turnAheadFromMs({ boundaryMs, barStartsMs, tempoRatio, lead, previousBoundaryMs: next > 0 ? boundariesMs[next - 1] : 0 })
	return ms >= fromMs ? boundaryMs : ms
}
