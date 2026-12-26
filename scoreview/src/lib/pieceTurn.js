// Turning past the end of a piece in an open setlist - pure, no DOM.
//
// A pedal knows one gesture, "on". At the last line it has nowhere to turn
// to, so the same gesture leads to the next piece - but never at once: the
// first step at the edge only offers the piece, the second one takes it.
// Switching drops the page on the stand, and someone who counts one line
// less than there is must not lose the last one of a concert piece.

/**
 * A second step this soon is the same foot: pedals bounce, and a held key
 * repeats. Below it a step neither switches nor withdraws the offer.
 */
export const CONFIRM_AFTER_MS = 600

/** Playback stopped this close to the end has reached it, not been paused. */
export const END_SLACK_MS = 300

/**
 * What a step does while `offer` stands.
 *
 * @param {?{dir: 1|-1, atMs: number}} offer
 * @param {1|-1} dir
 * @param {number} nowMs
 * @return {'turn'|'switch'|'ignore'} `turn`: page as usual, then ask offerAfterTurn()
 */
export function resolveStep(offer, dir, nowMs) {
	if (offer?.dir !== dir) {
		return 'turn'
	}
	return nowMs - offer.atMs >= CONFIRM_AFTER_MS ? 'switch' : 'ignore'
}

/**
 * The offer after a step that paged: one at the edge with a piece beyond
 * it, none anywhere else - also a standing offer for the other direction
 * goes, since the step led away from it.
 *
 * @param {object} step
 * @param {boolean} step.moved whether the view moved
 * @param {1|-1} step.dir
 * @param {{hasNext: boolean, hasPrevious: boolean}} step.position from lib/setlistNav.js
 * @param {number} step.nowMs
 * @return {?{dir: 1|-1, atMs: number}}
 */
export function offerAfterTurn({ moved, dir, position, nowMs }) {
	const there = dir > 0 ? position.hasNext : position.hasPrevious
	return !moved && there ? { dir, atMs: nowMs } : null
}

/**
 * Whether playback that just stopped had reached the end of the piece.
 *
 * @param {number} positionMs
 * @param {number} durationMs
 * @return {boolean}
 */
export function stoppedAtEnd(positionMs, durationMs) {
	return durationMs > 0 && positionMs >= durationMs - END_SLACK_MS
}
