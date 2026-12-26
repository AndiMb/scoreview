// Lays a recording along its score, off the main thread: a few seconds of
// arithmetic for a piece of some minutes (lib/audioAlign.js).
//
// Message in:  {samples: Float32Array, sampleRate, input} input from lib/followInput.js
// Messages out:
//   {type: 'progress', share}   0..1
//   {type: 'done', alignment}   see lib/audioAlign.js, null without anything to compare
//   {type: 'error', message}

import { alignAudio, audioChroma } from '../lib/audioAlign.js'

self.onmessage = ({ data }) => {
	try {
		// Reading the sound is most of the work; the search itself has no
		// steps worth reporting.
		const c36 = audioChroma(data.samples, data.sampleRate, (share) => self.postMessage({ type: 'progress', share: share * 0.85 }))
		self.postMessage({ type: 'done', alignment: alignAudio(c36, data.input) })
	} catch (err) {
		self.postMessage({ type: 'error', message: err?.message ?? String(err) })
	}
}
