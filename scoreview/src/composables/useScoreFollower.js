import { getCurrentScope, onScopeDispose, ref } from 'vue'
import { translate } from '../l10n.js'
import { chroma36, fftSizeFor, spectrumLevelDb } from '../lib/chroma.js'
import { shownBetweenReports } from '../lib/followerTime.js'
import { createGeneration } from '../lib/generation.js'
import { readStored, writeStored } from '../lib/storage.js'
import { createTapLoad } from '../lib/tapLoad.js'
import { TURN_LEADS } from '../lib/turnAhead.js'
import { createVoicePitch } from '../lib/voicePitch.js'

/** One tap of features - the rate the follower was measured at (tools/follow/replay.mjs HOP_MS). */
const TAP_MS = 50

const t = (text) => translate('scoreview', text)

// How early the page turns is kept on the device, not with the account: it
// depends on how much of the score the screen shows.
const TURN_LEAD_KEY = 'scoreview.followerTurnLead'

/**
 * Turning pages from the microphone (automatic page turning): the shared
 * microphone (useMicrophone.js, consumer `follower` - a source, never
 * blocks, so nothing can be stored, S7), an AnalyserNode read every 50 ms,
 * the follower itself in workers/followerWorker.js. The display hangs on
 * the follower's place through usePlayback.followTime, the same hook "Follow
 * me" uses: cursor, scrolling and paging follow without knowing where the
 * time comes from.
 *
 * The singer sets the starting place by tapping a note or entering a bar
 * (anchor): measured on rehearsal recordings, a tap before each run lifted
 * bars within one bar from about 71 % to 91 % and left no wrong turn. So
 * nothing moves before that tap (`waiting`) - in a rehearsal the follower
 * that found a place by itself was the one that jumped from the middle to
 * the end. After the tap the follower only corrects the place a few bars
 * either side (lib/steadyFollower.js).
 * `wait()` goes back to waiting, for announcements and a restart elsewhere.
 *
 * The taps come from the main thread and go missing while it is busy; the
 * follower reckons with the time that passed, and `busy` says when too much
 * goes missing to follow well (lib/tapLoad.js).
 *
 * @param {object} deps
 * @param {object} deps.microphone useMicrophone()
 * @param {() => Promise<?{notes: object[], parts: object[], options: object}>} deps.input lib/followInput.js, null while the score is not loaded
 * @param {(getter: ?(() => number)) => void} deps.followTime hang the display on a time, or let go
 * @return {object}
 */
export function useScoreFollower({ microphone, input, followTime }) {
	const active = ref(false)
	/** 'waiting' for a tap, else as lib/steadyFollower.js: 'following' | 'coasting' | 'holding' | 'paused' */
	const phase = ref('waiting')
	// Waiting since a wait() rather than since switching on (the status text).
	const held = ref(false)
	const error = ref('')
	// Too many taps go missing: the device is busy.
	const busy = ref(false)
	const stored = readStored(TURN_LEAD_KEY)
	/** How early the page turns: one of lib/turnAhead.js TURN_LEADS. */
	const turnLead = ref(TURN_LEADS.includes(stored) ? stored : 'normal')
	const tapLoad = createTapLoad({ everyMs: TAP_MS })

	let worker = null
	let analyser = null
	// The shared microphone source the analyser hangs on (useMicrophone.js).
	let source = null
	let context = null
	let timer = null
	let spectrum = null
	let voicePitch = null
	let report = null
	let starting = false
	// Reports of frames heard before this time belong to before the tap.
	let listenFromMs = Infinity
	let destroyed = false
	const generation = createGeneration()

	const nowMs = () => (context ? context.currentTime * 1000 : 0)
	const shownMs = () => shownBetweenReports(report, nowMs())

	function ensureWorker() {
		if (worker || destroyed) {
			return worker
		}
		worker = new Worker(new URL('../workers/followerWorker.js', import.meta.url))
		worker.onmessage = ({ data }) => {
			if (!active.value) {
				return
			}
			if (data.type === 'state') {
				// Reports of frames from before the tap, or still on their
				// way after wait(): nothing they say is shown - the next tap
				// starts afresh anyway.
				if (!(data.atMs >= listenFromMs)) {
					return
				}
				report = data
				phase.value = data.phase
			} else if (data.type === 'error') {
				// eslint-disable-next-line no-console
				console.error('ScoreView: score follower failed:', data.message)
				error.value = t('Automatic page turning stopped unexpectedly.')
				stop()
			}
		}
		worker.onerror = (event) => {
			event.preventDefault?.()
			error.value = t('Automatic page turning stopped unexpectedly.')
			stop()
			worker?.terminate()
			worker = null
		}
		return worker
	}

	/**
	 * Switch on - from a user action (the browser asks for the microphone).
	 *
	 * @param {?number} [startMs] where the singing starts, if known (the cursor)
	 */
	async function start(startMs = null) {
		if (active.value || starting || destroyed) {
			return
		}
		error.value = ''
		const mine = generation.next()
		starting = true
		let handle
		let score
		try {
			// The microphone first, while the tap still counts as a user
			// action; the MIDI may have to be fetched after.
			handle = await microphone.acquire('follower', { onStop: () => stop() })
			score = handle ? await input() : null
		} finally {
			if (generation.isCurrent(mine)) {
				starting = false
			}
		}
		if (!generation.isCurrent(mine)) {
			if (handle) {
				microphone.release('follower')
			}
			return
		}
		if (!handle) {
			return
		}
		if (!score) {
			microphone.release('follower')
			error.value = t('The score is not loaded yet.')
			return
		}
		const w = ensureWorker()
		if (!w) {
			microphone.release('follower')
			return
		}
		context = handle.context
		analyser = context.createAnalyser()
		analyser.fftSize = fftSizeFor(context.sampleRate)
		// No smoothing: the follower was measured on raw spectra, and its
		// own windows do the averaging.
		analyser.smoothingTimeConstant = 0
		source = handle.source
		source.connect(analyser)
		spectrum = new Float32Array(analyser.frequencyBinCount)
		// The singer's own voice, from the same spectrum (S7: no samples).
		voicePitch = createVoicePitch(context.sampleRate, analyser.fftSize)
		report = null
		listenFromMs = Infinity
		phase.value = 'waiting'
		held.value = false
		w.postMessage({ type: 'init', input: score })
		w.postMessage({ type: 'lead', turnLead: turnLead.value })
		if (Number.isFinite(startMs)) {
			anchor(startMs)
		}
		timer = setInterval(tap, TAP_MS)
		active.value = true
		followTime(shownMs)
	}

	function tap() {
		// Waiting for a tap: whatever the worker found would be thrown away at
		// the next anchor, and its FFT, voice pitch and global search cost a
		// phone's battery for nothing.
		if (!analyser || !worker || listenFromMs === Infinity) {
			return
		}
		analyser.getFloatFrequencyData(spectrum)
		const sampleRate = context.sampleRate
		const atMs = nowMs()
		tapLoad.tap(atMs)
		busy.value = tapLoad.busy()
		const c36 = chroma36(spectrum, sampleRate, analyser.fftSize)
		const message = {
			type: 'frame',
			c36,
			levelDb: spectrumLevelDb(spectrum, sampleRate, analyser.fftSize),
			voice: c36 ? voicePitch(spectrum) : null,
			atMs,
		}
		worker.postMessage(message, c36 ? [c36.buffer] : [])
	}

	/**
	 * The singer set the starting place (a tapped note, an entered bar).
	 *
	 * @param {number} scoreMs
	 */
	function anchor(scoreMs) {
		if (!worker || !Number.isFinite(scoreMs)) {
			return
		}
		const atMs = nowMs()
		worker.postMessage({ type: 'anchor', scoreMs, atMs })
		listenFromMs = atMs
		held.value = false
		quiet()
		// Shown at once, not 50 ms later with the worker's next report - and
		// standing there until it comes: nothing was heard yet, and a cursor
		// run on from the tap would be put back by the first report.
		report = { atMs, shownMs: scoreMs, tempoRatio: 1, phase: 'following', snapped: true }
		phase.value = 'following'
	}

	/** Undoes a pending anchorAfterSeek: listener off, timer cleared. */
	let cancelSeekAnchor = null

	/**
	 * Anchor where a seek lands. The viewer's navigation reports before it
	 * seeks, and the player keeps reporting the old place until its worklet
	 * confirms the seek ('timechange', lib/player.js) - so the place is read
	 * on that event; the silent clock has no such event and is read after
	 * 300 ms. A newer seek replaces a pending one, and stop() drops it.
	 *
	 * @param {?{getCurrentTimeMs: function(): number, addEventListener?: function(string, function(): void): void, removeEventListener?: function(string, function(): void): void}} source the playback clock
	 */
	function anchorAfterSeek(source) {
		cancelSeekAnchor?.()
		if (!source) {
			return
		}
		let timer = null
		const cancel = () => {
			clearTimeout(timer)
			source.removeEventListener?.('timechange', take)
			if (cancelSeekAnchor === cancel) {
				cancelSeekAnchor = null
			}
		}
		function take() {
			cancel()
			const ms = source.getCurrentTimeMs()
			if (Number.isFinite(ms)) {
				anchor(ms)
			}
		}
		cancelSeekAnchor = cancel
		source.addEventListener?.('timechange', take)
		timer = setTimeout(take, 300)
	}

	/**
	 * Stop following until the next tap: the score stays where it is, the
	 * microphone stays open (no second permission question on a phone).
	 */
	function wait() {
		if (!active.value) {
			return
		}
		const shown = shownMs()
		listenFromMs = Infinity
		report = Number.isFinite(shown) ? { atMs: nowMs(), shownMs: shown, tempoRatio: 1, phase: 'waiting' } : null
		phase.value = 'waiting'
		held.value = true
		quiet()
	}

	/** No taps were due: a wait or a new start is no gap. */
	function quiet() {
		tapLoad.reset()
		busy.value = false
	}

	/** The next of short, normal, early - for one button that steps through them. */
	function nextTurnLead() {
		turnLead.value = TURN_LEADS[(TURN_LEADS.indexOf(turnLead.value) + 1) % TURN_LEADS.length]
		writeStored(TURN_LEAD_KEY, turnLead.value)
		worker?.postMessage({ type: 'lead', turnLead: turnLead.value })
	}

	function stop() {
		generation.invalidate()
		starting = false
		cancelSeekAnchor?.()
		if (!active.value) {
			return
		}
		clearInterval(timer)
		timer = null
		// analyser.disconnect() alone cuts only the analyser's outputs. The
		// source is shared (tuner, intonation, recorder keep it alive), and
		// each switch on and off would leave another analyser hanging on it.
		try {
			source?.disconnect(analyser)
		} catch {
			// Already gone with the microphone chain.
		}
		try {
			analyser?.disconnect()
		} catch {
			// Already gone with the microphone chain.
		}
		source = null
		analyser = null
		spectrum = null
		voicePitch = null
		report = null
		listenFromMs = Infinity
		context = null
		active.value = false
		held.value = false
		quiet()
		followTime(null)
		microphone.release('follower')
	}

	function toggle(startMs = null) {
		if (active.value || starting) {
			stop()
		} else {
			start(startMs)
		}
	}

	// On a hidden page nobody reads the score, and the browser may starve
	// the timer anyway. Switching back on is a deliberate act (S3).
	const onVisibilityChange = () => {
		if (document.visibilityState === 'hidden') {
			stop()
		}
	}
	if (typeof document !== 'undefined') {
		document.addEventListener('visibilitychange', onVisibilityChange)
	}

	function destroy() {
		destroyed = true
		stop()
		worker?.terminate()
		worker = null
		// Here and not only on scope dispose: a caller outside an effect
		// scope ends the follower with destroy() alone.
		if (typeof document !== 'undefined') {
			document.removeEventListener('visibilitychange', onVisibilityChange)
		}
	}

	if (getCurrentScope()) {
		onScopeDispose(destroy)
	}

	return { active, phase, held, error, busy, turnLead, nextTurnLead, start, stop, toggle, anchor, anchorAfterSeek, wait, destroy }
}
