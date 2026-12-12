// The microphone score follower, off the main thread.
//
// The viewer reads the spectrum from its AnalyserNode (only a main-thread
// object can) and posts features every 50 ms; the place in the score comes
// back. Why a worker: matching and the correction nearby must not cost the
// main thread frames of cursor and scrolling - the taps come from there, and
// every tap it misses is sound the follower does not hear.
//
// Nothing here keeps sound: what arrives are 36 chroma values, a level and
// the pitch of the clearest voice per tap (S7), and they are forgotten after
// the follower's short history.
//
// Messages in:
//   {type: 'init', input}               input from lib/followInput.js
//   {type: 'lead', turnLead}            how early to turn (lib/turnAhead.js TURN_LEADS)
//   {type: 'frame', c36, levelDb, voice, atMs} one tap; c36 null when nothing is in range,
//                                       voice from lib/voicePitch.js. Sent only after an
//                                       anchor and until the singer waits again.
//   {type: 'anchor', scoreMs, atMs}     the singer tapped the starting place
// Messages out:
//   {type: 'state', atMs, phase, shownMs, snapped, confirmedMs, tempoRatio, matched, jumped}
//   {type: 'error', message}

import { createFollowDisplay } from '../lib/followDisplay.js'
import { buildFollowReference } from '../lib/followRef.js'
import { createSteadyFollower } from '../lib/steadyFollower.js'

/** How far ahead of the confirmed place the display runs while the music moves. */
const SHOWN_LEAD_MS = 600

let follower = null
let display = null
let turnLead = 'normal'

self.onmessage = ({ data }) => {
	try {
		if (data.type === 'init') {
			const { notes, parts, options } = data.input
			// Shown ahead of what the sound confirmed: the confirmation is late
			// (measured on hand-labelled rehearsal recordings: ~270 ms), and a
			// singer must see the next system before reaching it - the cursor,
			// the scrolling and the system band all hang on this time.
			const reference = buildFollowReference(notes, parts, options)
			follower = createSteadyFollower(reference, { time: { leadMs: SHOWN_LEAD_MS } })
			display = createFollowDisplay({
				reference,
				systemStartsMs: options.systemStartsMs ?? [],
				barStartsMs: options.measureStartsMs ?? [],
			})
			display.setLead(turnLead)
		} else if (data.type === 'lead') {
			turnLead = data.turnLead
			display?.setLead(turnLead)
		} else if (!follower) {
			// Frames before the reference exists have nothing to match against.
		} else if (data.type === 'anchor') {
			follower.anchor(data.scoreMs, data.atMs)
			display.anchor(data.scoreMs)
		} else if (data.type === 'frame') {
			const state = follower.step({ c36: data.c36, levelDb: data.levelDb, voice: data.voice }, data.atMs)
			const { shownMs, snapped } = display.shown(state, follower.shownMs(data.atMs))
			self.postMessage({
				type: 'state',
				atMs: data.atMs,
				phase: state.phase,
				shownMs,
				// Moved ahead to the next system, or standing: the display
				// must not run on from there by itself.
				snapped,
				confirmedMs: state.confirmedMs,
				tempoRatio: state.tempoRatio,
				matched: state.matched,
				jumped: state.jumped,
			})
		}
	} catch (err) {
		self.postMessage({ type: 'error', message: String(err?.message ?? err) })
	}
}
