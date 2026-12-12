// The follower's two times - pure, no DOM, no AudioContext.
//
// - **confirmed**: the last place the sound actually matched. Only this one
//   may turn a page or count as a jump (A2 = 0: never turn on a guess).
// - **shown**: what the cursor displays - confirmed plus the time since,
//   at the measured tempo, pulled smoothly towards each new confirmation.
//   Without the second time the cursor would tick at 20 Hz in steps of
//   50 ms against a 60 Hz display.
//
// In a pause the shown time runs on at most `coastMs` (fermatas and general
// pauses are music) and then stands. A real jump moves it at once.
//
// `leadMs` shows the place that much ahead of the confirmation, out of the
// same budget: the confirmation is always late (the analysis window, the
// warp's need for a few frames of evidence; measured on hand-labelled
// rehearsal recordings: median ~270 ms behind), and a singer must see the
// next system before reaching it. Taken from the run-on, a pause still ends
// where it ended without a lead - the lead only moves the cursor while the
// music moves.

/**
 * @param {object} [options]
 * @param {number} [options.coastMs] how far to run on without confirmation
 * @param {number} [options.jumpMs] a correction larger than this is shown at once
 * @param {number} [options.pullPerSecond] share of the gap closed per second
 * @param {number} [options.leadMs] how far ahead of the confirmation to show, within coastMs
 * @return {object}
 */
export function createFollowerTime({ coastMs = 1500, jumpMs = 400, pullPerSecond = 4, leadMs = 0 } = {}) {
	const lead = Math.min(Math.max(0, leadMs), coastMs)
	let confirmedMs = null
	let confirmedAt = null
	let tempo = 1
	let shown = null
	let shownAt = null

	/**
	 * A new confirmation from the follower.
	 *
	 * @param {number} scoreMs confirmed place
	 * @param {number} atMs when (performance/wall time)
	 * @param {number} tempoRatio performance tempo relative to the score
	 */
	function confirm(scoreMs, atMs, tempoRatio) {
		confirmedMs = scoreMs
		confirmedAt = atMs
		tempo = tempoRatio
	}

	/** Forget everything - the next confirmation is shown at once. */
	function reset() {
		confirmedMs = null
		confirmedAt = null
		shown = null
		shownAt = null
	}

	/**
	 * Where the shown time should be at `nowMs`, without smoothing.
	 *
	 * @param {number} nowMs
	 * @return {?number}
	 */
	function target(nowMs) {
		if (confirmedMs === null) {
			return null
		}
		const since = Math.min(Math.max(0, nowMs - confirmedAt) + lead, coastMs)
		return confirmedMs + since * tempo
	}

	/**
	 * The shown time at `nowMs`; call once per display frame.
	 *
	 * @param {number} nowMs
	 * @return {?number}
	 */
	function shownMs(nowMs) {
		const goal = target(nowMs)
		if (goal === null) {
			return null
		}
		if (shown === null || Math.abs(goal - shown) > jumpMs) {
			shown = goal
		} else {
			const dt = Math.max(0, nowMs - shownAt) / 1000
			// Advance with the music, then close part of the remaining gap.
			const advanced = shown + dt * 1000 * (nowMs - confirmedAt + lead < coastMs ? tempo : 0)
			const share = Math.min(1, dt * pullPerSecond)
			shown = advanced + (goal - advanced) * share
		}
		shownAt = nowMs
		return shown
	}

	return { confirm, reset, shownMs, confirmedMs: () => confirmedMs, target }
}

/**
 * The shown time between two reports of the follower worker: the last shown
 * place, run on at the measured tempo while the follower follows or runs
 * on without a match (lib/steadyFollower.js) - the
 * worker reports every 50 ms, the display draws at 60 Hz. Never further
 * than `maxAheadMs` past the report: a worker that stopped answering must
 * not carry the cursor on by itself. NaN while nothing is known, which
 * leaves the display on its own clock (usePlayback.followTime).
 *
 * @param {?{atMs:number, shownMs:?number, tempoRatio:number, phase:string, snapped?:boolean}} report
 * @param {number} nowMs on the same clock as report.atMs
 * @param {number} [maxAheadMs]
 * @return {number}
 */
export function shownBetweenReports(report, nowMs, maxAheadMs = 250) {
	if (!report || !Number.isFinite(report.shownMs)) {
		return NaN
	}
	// Moved ahead to the next system (lib/voiceTurns.js): it waits there.
	if ((report.phase !== 'following' && report.phase !== 'coasting') || report.snapped) {
		return report.shownMs
	}
	const since = Math.min(Math.max(0, nowMs - report.atMs), maxAheadMs)
	return report.shownMs + since * (report.tempoRatio || 1)
}
