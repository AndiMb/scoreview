// Whether the microphone follower's taps come on time - pure, no DOM.
//
// The follower reads the spectrum from the main thread every 50 ms
// (composables/useScoreFollower.js). A phone busy with rendering, scrolling
// and turning the page taps late or not at all, and what was sung in the
// gap is not heard. The follower reckons with the time that passed, but
// with too much missing it follows worse - measured on phone recordings:
// bars within one bar 99.7 % with every fifth tap missing, 88.5 % with
// every second. The singer is told, so a poor result has a visible reason.

/**
 * @param {object} [options]
 * @param {number} [options.everyMs] the tapping interval
 * @param {number} [options.windowMs] how far back to look
 * @param {number} [options.busyShare] share of the time without a tap that counts as busy
 * @return {object}
 */
export function createTapLoad({ everyMs = 50, windowMs = 10000, busyShare = 0.2 } = {}) {
	// Taps of the last window: {atMs, missedMs}.
	let taps = []

	/**
	 * @param {number} atMs time of a tap
	 */
	function tap(atMs) {
		const last = taps[taps.length - 1]
		const gap = last ? atMs - last.atMs : everyMs
		// Timers are never exact: half an interval late is still on time.
		taps.push({ atMs, missedMs: gap > 1.5 * everyMs ? gap - everyMs : 0 })
		while (taps.length && taps[0].atMs < atMs - windowMs) {
			taps.shift()
		}
	}

	/**
	 * @return {number} share of the window's time in which no tap came
	 */
	function missedShare() {
		if (taps.length < 2) {
			return 0
		}
		const span = taps[taps.length - 1].atMs - taps[0].atMs
		const missed = taps.slice(1).reduce((sum, t) => sum + t.missedMs, 0)
		return span > 0 ? missed / span : 0
	}

	return {
		tap,
		missedShare,
		busy: () => missedShare() > busyShare,
		reset: () => {
			taps = []
		},
	}
}
