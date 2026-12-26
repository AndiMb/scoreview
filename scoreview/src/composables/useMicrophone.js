import { generateFilePath } from '@nextcloud/router'
import { computed, getCurrentScope, onScopeDispose, ref, watch } from 'vue'
import { withAppVersion } from '../lib/assetVersion.js'
import { audioSession } from '../lib/audioSession.js'
import { classifyMicError, mayUseCapturePath, MIC_CONSTRAINTS } from '../lib/micAccess.js'
import { inputLatencyMs } from '../lib/recordingAlign.js'

// Eigener Webpack-Einstieg, unveraendert neben den anderen Bundles
// (webpack.config.js) - ein AudioWorklet laedt sich per addModule(url), unter
// fester Adresse; die App-Version haelt einen alten Stand aus dem Cache fern.
const CAPTURE_WORKLET_URL = withAppVersion(generateFilePath('scoreview', 'js', 'scoreview-capture-worklet.js'), SCOREVIEW_APP_VERSION)

/** Fehlername, wenn die Strecke abgebaut wurde, waehrend das Worklet lud. */
const TORN_DOWN = 'ScoreViewTornDown'

/**
 * Die gemeinsame Mikrofonstrecke (docs/architecture.md, Abschnitt Mikrofon) - **die einzige
 * Stelle mit `getUserMedia`** in der App.
 *
 * - **An- und Abmelden je Nutzer** (`recorder`, `intonation`, `tuner`, `follower`):
 *   Solange niemand angemeldet ist, ist das Mikrofon aus, und zwar ganz - die
 *   Spuren werden gestoppt, die Anzeige des Browsers erlischt (pro
 *   Nutzung ausdruecklich einzuschalten).
 * - **Eine Handlung schaltet alles aus**: `turnOff()` sagt jedem
 *   Nutzer Bescheid und baut die Strecke ab. Der rote Punkt in der Leiste
 *   (MicIndicator.vue) ruft genau das.
 * - **Der Aufnahmeweg ist nur fuer Aufnahme und Analyse** (S7): Aufnahme,
 *   Intonation und Stimmgeraet bekommen Bloecke - das Stimmgeraet liest sie
 *   nur und schreibt nichts. Wer sich als `follower` anmeldet, bekommt die
 *   Quelle fuer eigene Analyser, aber keine Bloecke. Das Mitverfolgen kann
 *   also strukturell nichts speichern.
 * - **Im Wiedergabe-AudioContext**, damit Zeitstempel, Latenz und Sequencer
 *   dieselbe Uhr haben (lib/recordingAlign.js). Nur ohne Ton (stummer
 *   Platzhalter) entsteht ein eigener.
 *
 * Ob das Mikrofon geht, zeigt allein der Fehler von getUserMedia
 * (lib/micAccess.js) - nie der User-Agent.
 *
 * @param {object} deps
 * @param {() => ?AudioContext} deps.audioContext der der Wiedergabe, falls es einen gibt
 * @param {(reason: string) => () => void} [deps.holdAudio] keeps that context
 *   awake while the microphone captures through it (lib/audioIdle.js)
 * @return {object}
 */
export function useMicrophone({ audioContext, holdAudio = () => () => {} }) {
	/** Wer das Mikrofon gerade nutzt, in Anmeldereihenfolge. */
	const consumers = ref([])
	/** Der letzte Fehler: {kind: 'blocked'|'noDevice'|'busy'|'other', name}. */
	const error = ref(null)
	const active = computed(() => consumers.value.length > 0)
	/**
	 * Who wants the microphone, on or still starting: consumer -> its latest
	 * request. A user may switch off and on again while the browser asks;
	 * only the latest request gets the chain, and an answer to an older one
	 * must not take it away again.
	 */
	const wanted = new Map()

	let stream = null
	let context = null
	let ownContext = null
	let source = null
	let captureNode = null
	let inputLatency = 0
	// Releases the hold on the shared playback context - a resting context
	// delivers no blocks, and intonation and recording would stand still.
	let releaseAudio = null
	// Gives the session type back to playback once the tracks stopped
	// (lib/audioSession.js, issue #23).
	let releaseSession = null
	// Wer gerade die Strecke aufbaut - ein zweiter Aufruf waehrend der
	// Rueckfrage des Browsers wartet darauf, statt ein zweites Mal zu fragen.
	let starting = null
	// Dasselbe fuer das Aufnahme-Worklet: addModule() ist asynchron, und zwei
	// Nutzer (Aufnahme und Intonation), die gleichzeitig einschalten, bauten
	// sonst je einen Knoten - jeder Block kaeme doppelt bei den Hoerern an.
	let capturing = null
	const blockListeners = new Set()
	const stopHandlers = new Map()
	// Whether a MessagePort is attached to the worklet (attachPort()).
	let sidePort = false

	/**
	 * Mikrofon fuer einen Nutzer einschalten. Muss aus einer Nutzerhandlung
	 * kommen (Klick) - sonst verweigern Browser Rueckfrage und AudioContext.
	 *
	 * @param {'recorder'|'intonation'|'tuner'|'follower'} consumer
	 * @param {object} [options]
	 * @param {() => void} [options.onStop] gerufen, wenn die Strecke von aussen
	 *   abgeschaltet wird (roter Punkt, Stueckwechsel)
	 * @return {Promise<?{context: AudioContext, source: MediaStreamAudioSourceNode, inputLatencyMs: number, onBlocks?: (listener: (block: {samples: Float32Array, contextTimeSec: number}) => void) => (() => void), attachPort?: (port: MessagePort) => boolean, detachPort?: () => void}>}
	 *   null, wenn das Mikrofon nicht verfuegbar ist - dann steht der Grund in `error` -
	 *   or when this request was withdrawn or replaced meanwhile
	 */
	async function acquire(consumer, { onStop } = {}) {
		error.value = null
		const request = {}
		wanted.set(consumer, request)
		const withdrawn = () => wanted.get(consumer) !== request
		try {
			if (!starting) {
				starting = ensureStream().finally(() => {
					starting = null
				})
			}
			await starting
			if (!withdrawn() && mayUseCapturePath(consumer)) {
				await ensureCapture()
			}
		} catch (err) {
			const stale = withdrawn()
			if (!stale) {
				wanted.delete(consumer)
			}
			if (stale || err?.name === TORN_DOWN) {
				teardownIfUnwanted()
				// Kein Geraetefehler, sondern gewollt abgeschaltet - keine Meldung.
				return null
			}
			error.value = { kind: classifyMicError(err), name: err?.name ?? '' }
			teardownIfUnwanted()
			return null
		}
		if (withdrawn()) {
			teardownIfUnwanted()
			return null
		}
		if (!consumers.value.includes(consumer)) {
			consumers.value = [...consumers.value, consumer]
		}
		if (onStop) {
			stopHandlers.set(consumer, onStop)
		}
		const handle = { context, source, inputLatencyMs: inputLatency }
		if (mayUseCapturePath(consumer)) {
			handle.onBlocks = (listener) => {
				blockListeners.add(listener)
				updateToMain()
				return () => {
					blockListeners.delete(listener)
					updateToMain()
				}
			}
			handle.attachPort = attachPort
			handle.detachPort = detachPort
		}
		return handle
	}

	/**
	 * Sends the blocks also to `port`, straight from the audio thread - for
	 * the pitch worker, which then needs no detour through the main thread.
	 * One port at a time; a new one replaces the old. The blocks keep coming
	 * through onBlocks() for whoever listens there (recording, tuner).
	 *
	 * @param {MessagePort} port transferred to the worklet
	 * @return {boolean} false where the port cannot go there (no capture node,
	 *   or a browser that cannot transfer a MessagePort to an AudioWorklet) -
	 *   then the caller listens through onBlocks() instead
	 */
	function attachPort(port) {
		if (!captureNode) {
			return false
		}
		try {
			captureNode.port.postMessage({ type: 'attach', port }, [port])
		} catch {
			return false
		}
		sidePort = true
		return true
	}

	/** Ends attachPort(); the worklet closes its end of the port. */
	function detachPort() {
		if (sidePort && captureNode) {
			captureNode.port.postMessage({ type: 'detach' })
		}
		sidePort = false
	}

	/**
	 * Tells the worklet whether the main thread wants blocks: with only the
	 * pitch worker listening (attachPort), none need to cross it.
	 */
	function updateToMain() {
		captureNode?.port.postMessage({ type: 'main', on: blockListeners.size > 0 })
	}

	/**
	 * Ein Nutzer ist fertig. Der letzte schaltet das Mikrofon ab.
	 *
	 * @param {string} consumer
	 */
	function release(consumer) {
		stopHandlers.delete(consumer)
		wanted.delete(consumer)
		consumers.value = consumers.value.filter((c) => c !== consumer)
		teardownIfUnwanted()
	}

	/**
	 * Off, unless somebody has the microphone or is about to get it. While
	 * the stream is being opened there is nothing to take down yet - acquire()
	 * asks again once it is there.
	 */
	function teardownIfUnwanted() {
		if (wanted.size === 0 && !starting) {
			teardown()
		}
	}

	/** Alles aus, mit einer Handlung. */
	function turnOff() {
		// Kopie: Jeder Handler meldet sich selbst ab und aendert dabei die Karte.
		for (const handler of [...stopHandlers.values()]) {
			try {
				handler()
			} catch (err) {
				// eslint-disable-next-line no-console
				console.error('ScoreView: turning off a microphone user failed.', err)
			}
		}
		stopHandlers.clear()
		wanted.clear()
		consumers.value = []
		teardownIfUnwanted()
	}

	async function ensureStream() {
		// Laeuft die Strecke schon, bleibt sie, wo sie ist - auch wenn
		// inzwischen der Ton geladen ist: Ein Umbau mitten in einer Aufnahme
		// risse sie entzwei. Den Wechsel des Wiedergabe-Kontexts faengt der
		// Watcher unten ab.
		if (stream && context) {
			return
		}
		if (!navigator.mediaDevices?.getUserMedia) {
			// Unsicherer Kontext oder eine WebView ohne Medien-API: dieselbe
			// Aussage wie eine Ablehnung.
			const err = new Error('getUserMedia is missing')
			err.name = 'NotSupportedError'
			throw err
		}
		// Before the request, as the Audio Session spec orders it for capture:
		// on iOS the type decides how the input is routed.
		releaseSession?.()
		releaseSession = audioSession.forCapture()
		let neu
		try {
			neu = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS)
		} catch (err) {
			releaseSession()
			releaseSession = null
			throw err
		}
		stream = neu
		context = audioContext() ?? (ownContext = ownContext ?? new AudioContext())
		if (context !== ownContext) {
			releaseAudio?.()
			releaseAudio = holdAudio('microphone')
		}
		await context.resume()
		source = context.createMediaStreamSource(stream)
		const settings = stream.getAudioTracks()[0]?.getSettings?.() ?? {}
		inputLatency = inputLatencyMs({ trackLatencySec: settings.latency, baseLatencySec: context.baseLatency })
		// Endet die Spur von aussen (Geraet abgezogen, Erlaubnis entzogen),
		// soll die Anzeige nicht weiter „Mikrofon an" behaupten.
		for (const track of stream.getAudioTracks()) {
			track.addEventListener('ended', () => turnOff())
		}
	}

	function ensureCapture() {
		if (captureNode) {
			return Promise.resolve()
		}
		if (!capturing) {
			const building = buildCapture().finally(() => {
				if (capturing === building) {
					capturing = null
				}
			})
			capturing = building
		}
		return capturing
	}

	async function buildCapture() {
		const ctx = context
		await ctx.audioWorklet.addModule(CAPTURE_WORKLET_URL)
		// Waehrend addModule() abgebaut (letzter Nutzer weg, roter Punkt):
		// Ein Knoten an einer Strecke, die es nicht mehr gibt, liefe ins Leere.
		if (context !== ctx || !source) {
			const err = new Error('Microphone chain torn down while it was being built')
			err.name = TORN_DOWN
			throw err
		}
		captureNode = new AudioWorkletNode(context, 'scoreview-capture', {
			numberOfInputs: 1,
			numberOfOutputs: 1,
			outputChannelCount: [1],
		})
		captureNode.port.onmessage = (event) => {
			for (const listener of blockListeners) {
				listener(event.data)
			}
		}
		updateToMain()
		source.connect(captureNode)
		// Das Worklet schreibt nichts in seinen Ausgang - angeschlossen wird
		// er trotzdem: Ein Knoten ohne Weg zum Ausgang wird vom Browser nicht
		// zuverlaessig verarbeitet.
		captureNode.connect(context.destination)
	}

	function teardown() {
		sidePort = false
		// A capture node still being built belongs to this chain, not to the
		// next one.
		capturing = null
		if (captureNode) {
			// 'stop' also closes an attached port in the worklet.
			captureNode.port.postMessage('stop')
			captureNode.port.onmessage = null
			captureNode.disconnect()
			captureNode = null
		}
		source?.disconnect()
		source = null
		stream?.getTracks().forEach((track) => track.stop())
		stream = null
		releaseSession?.()
		releaseSession = null
		blockListeners.clear()
		releaseAudio?.()
		releaseAudio = null
		if (ownContext) {
			ownContext.close().catch(() => {})
			ownContext = null
		}
		context = null
	}

	// Stueckwechsel oder neu geladener Ton: Der Kontext, an dem die Strecke
	// hing, ist weg. Weiterlaufen hiesse Zeitstempel einer Uhr, die niemand
	// mehr liest - lieber sichtbar aus.
	watch(() => audioContext(), (neu) => {
		if (context && context !== ownContext && neu !== context) {
			turnOff()
		}
	})

	// Raeumt sich selbst ab, wenn der Besitzer geht - ScoreViewer ruft den
	// Abbau zwar ausdruecklich (in fester Reihenfolge, siehe beforeUnmount),
	// aber eine vergessene Zeile dort liesse sonst Mikrofon und Kontext offen. Doppelt
	// aufgerufen schadet der Abbau nicht.
	if (getCurrentScope()) {
		onScopeDispose(turnOff)
	}

	return {
		consumers,
		active,
		error,
		acquire,
		release,
		turnOff,
	}
}
