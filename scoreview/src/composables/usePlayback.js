import axios from '@nextcloud/axios'
import { computed, getCurrentScope, onScopeDispose, ref, shallowRef } from 'vue'
import { translate } from '../l10n.js'
import { createDropoutCounter, createFrameRateMeter } from '../lib/audioHealth.js'
import { audioSession } from '../lib/audioSession.js'
import { readTrackLayout } from '../lib/midiNotes.js'
import { resolveMixerChannels } from '../lib/mixerLayout.js'
import {
	createLatencySmoother,
	createTimeSmoother,
	MAX_MANUAL_OFFSET_MS,
	MIN_MANUAL_OFFSET_MS,
	resolveLatencyMs,
	toDisplayTimeMs,
} from '../lib/playbackTime.js'
import { normalizeReferencePitch } from '../lib/referencePitch.js'
import { abortableDelay, retryAfterMs } from '../lib/retryAfter.js'
import { createSilentClock } from '../lib/silentClock.js'
import { createSoundFontCache } from '../lib/soundFontCache.js'
import { readStored, writeStored } from '../lib/storage.js'
import { WORKLET_URL } from '../workletUrl.js'

const t = (text, vars) => translate('scoreview', text, vars)

/** @type {?Promise<typeof import('../lib/player.js')>} */
let playerModule = null
/**
 * The same module once it is there - a parked rig (lib/player.js) can only
 * exist after that, so asking needs no await.
 *
 * @type {?typeof import('../lib/player.js')}
 */
let loadedPlayerModule = null

/**
 * The real player (lib/player.js) with spessasynth, as a chunk of its own:
 * it is the largest part of the viewer and nothing before the first sound
 * needs it. One promise per page; a failed load (network) may succeed on
 * the next try.
 *
 * Also called by the offline page, so the chunk is fetched - and stored by
 * its service worker - while there is a network (E14).
 *
 * @return {Promise<typeof import('../lib/player.js')>}
 */
export function preloadPlayer() {
	playerModule ??= import(/* webpackChunkName: "player" */ '../lib/player.js').then((module) => {
		loadedPlayerModule = module
		return module
	}, (err) => {
		playerModule = null
		throw err
	})
	return playerModule
}

// Der Wert von Hand fuer den Bild/Ton-Abgleich - GERAETEWEISE gespeichert,
// bewusst anders als Farbe und Form der Hervorhebung (useViewerPreferences.js,
// die liegen serverseitig am Nutzerkonto). Deren Begruendung ("am Rechner
// vorbereitet, am Tablet gelesen") kehrt sich hier um: Der richtige Wert ist
// am Desktop 0 und am Telefon mit Bluetooth-Kopfhoerern 250. Am Konto
// gespeichert waere er auf dem jeweils anderen Geraet garantiert falsch.
const AUDIO_OFFSET_STORAGE_KEY = 'scoreview:audio-offset-ms'

// Näherung für die Transport-Gesamtdauer im stummen Platzhalter-Modus -
// letztes Timing-Event plus Puffer für den Ausklang der letzten Note. Mit
// echtem Player kommt die Dauer stattdessen von player.durationMs.
const DURATION_PADDING_MS = 2000

// How often to wait for a SoundFont another request is downloading: at up to
// 30 s each, this outlasts the server's 300 s download limit.
const SOUNDFONT_BUSY_RETRIES = 12

// Grenzen des Tempofaktors auf playbackRate (nur in diesem Bereich
// gemessen, dass die Zeitachse tempounabhängig bleibt) - die BPM-Eingabe
// rechnet innerhalb dieser Grenzen.
const MIN_TEMPO_FACTOR = 0.5
const MAX_TEMPO_FACTOR = 1.5

// Auf Modulebene, nicht je Viewer: Ist kein geparkter Synthesizer mehr da
// (lib/player.js, parkRig() - seine Frist lief ab), baut der naechste Player
// neu auf, und selbst ein neu geoeffneter Viewer auf derselben Seite soll die
// ~40 MB nicht noch einmal laden; der Export rendert ebenfalls daraus (E11,
// lib/soundFontCache.js).
const soundFontCache = createSoundFontCache()

/** What holdAudio() returns when there is no context to hold. */
const NO_HOLD = Object.assign(() => {}, { ready: Promise.resolve() })

/**
 * Die Zeitquelle und alles, was unmittelbar an ihr hängt: SoundFont holen,
 * Player oder stummen Platzhalter aufsetzen, Transport, Tempo und
 * Mixerkanäle. Das Wachhalten des Bildschirms hängt seit dem
 * Aufführungsmodus nicht mehr an der Wiedergabe allein und steht deshalb in
 * useWakeLock.js.
 *
 * Siebtes und letztes Composable aus der Zerlegung von `ScoreViewer.vue` -
 * und das größte, weil diese
 * Dinge tatsächlich eine Einheit sind: `hasRealPlayer` entscheidet über den
 * Mixer, der Tempofaktor über die Metronom-Terminierung, und der Wechsel
 * zwischen echtem Player und Platzhalter muss all das gleichzeitig umstellen.
 *
 * `clock` erfüllt in beiden Fällen dieselbe kleine Schnittstelle
 * (`getCurrentTimeMs`/`play`/`pause`/`seek`/`isPlaying`/`addEventListener`),
 * siehe `lib/player.js` und `lib/silentClock.js`. Der Rest der App muss den
 * Unterschied nur für die Zusatzfunktionen kennen.
 *
 * @param {object} deps
 * @param {import('vue').ShallowRef} deps.clock geteilter Ref auf die Zeitquelle
 * @param {import('vue').ShallowRef} deps.durationMs geteilter Ref
 * @param {number} deps.defaultTempoBpm MuseScores Vorgabe für Partituren ohne
 *   Tempoangabe (M8: `metadata.tempo` kann 0 sein)
 */
export function usePlayback({ clock, durationMs, defaultTempoBpm }) {
	// Started with the viewer, so the synth code loads while the status is
	// polled and the first page is fetched - by the time the SoundFont is
	// in, it usually is too. A score without a SoundFont never uses it; the
	// chunk is then fetched for nothing, but costs no parsing on the
	// critical path either.
	preloadPlayer().catch(() => {})
	// Die ROHE Zeit der Audiouhr. Bezugsgroesse fuer alles, was gegen
	// dieselbe Uhr terminiert oder springt (Metronom, Loop, seek).
	const currentTimeMs = ref(0)
	// Was gerade zu HOEREN ist - um die Ausgabelatenz zurueckgerechnet und
	// geglaettet. Fuer Cursor, Autoscroll, Taktanzeige, Suchlauf. Warum
	// beides getrennt sein muss, steht im Kopfkommentar von
	// lib/playbackTime.js.
	const displayTimeMs = ref(0)
	const isPlaying = ref(false)
	// Stummes Mitblaettern („Folgt mir"): liefert die Zeit der Leitung, oder
	// null. Treibt nur die Anzeigezeit - die eigene Uhr steht, es klingt
	// nichts, und Loop und Metronom (rohe Zeit) bleiben unberuehrt.
	let externalTime = null
	const hasRealPlayer = ref(false)
	// Warum es keinen Ton gibt, im Klartext für die Nutzerin - nicht pauschal
	// "nicht konfiguriert", wenn in Wahrheit der SoundFont-Abruf oder der
	// Synthesizer gescheitert ist. Eine Pauschalmeldung machte "die App gibt
	// keinen Ton aus" von außen undiagnostizierbar.
	const playbackError = ref('')
	// Faktor auf playbackRate (die Zeitachse bleibt davon unberührt), nur
	// Anzeige und Eingabe sind BPM.
	const tempo = ref(1)
	// Transposition des Klangs in Halbtoenen (H6); gilt ueber Stueckwechsel
	// hinweg, bis usePracticeSettings den Wert der neuen Partitur setzt.
	const transpose = ref(0)
	// a' the synthesizer plays at - set from the user's setting (ScoreViewer.vue).
	const referencePitch = ref(440)
	// Was zuletzt an den Player ging - der Uebe-Track (H1) rendert genau
	// diese Mischung, gleich, ob sie aus dem Mixer, „Meine Stimme" oder dem
	// Coach stammt. Eine Quelle statt einer zweiten Mischlogik.
	const applied = { volumes: new Map(), pans: new Map(), programs: new Map() }
	const baseTempoBpm = ref(defaultTempoBpm)
	const tempoGuessed = ref(false)
	const mixerChannels = shallowRef([])
	const presetList = shallowRef([])
	// Die Bytes von score.mid, sobald der echte Player sie geholt hat - fuer
	// die Partiturfakten (Anfangston, lib/midiNotes.js). So wird das MIDI nur
	// einmal geladen; im stummen Modus bleibt es null, dort gibt es auch
	// keinen Ton, der es braeuchte - also keine zusaetzliche Anfrage.
	const midiData = shallowRef(null)
	// Zaehlt Tempoeingriffe VON HAND (Regler). Der Speed-Trainer beobachtet
	// ihn und endet beim ersten - setTempoBpm() zaehlt bewusst nicht
	// mit, sonst beendete sich der Trainer mit seinem eigenen Schritt.
	const manualTempoChanges = ref(0)
	// SoundFont-Ladefortschritt (~40MB, "das wird auf dem Tablet zuerst
	// wehtun") statt stummem Warten - getrennt vom permanenten
	// playbackError (der bedeutet "geht nicht", hier heißt es "noch nicht").
	const soundFontLoading = ref(false)
	const soundFontLoadPercent = ref(0)

	// Der Bild/Ton-Abgleich. `latencyMs` ist der tatsaechlich angewandte
	// Gesamtwert (Automatik + Hand), `manualOffsetMs` nur der Anteil von Hand.
	const latencyMs = ref(0)
	const manualOffsetMs = ref(leseGespeichertenVersatz())
	const automaticLatencyMs = ref(0)
	// Woher die Automatik ihren Wert hat - fuer die Betriebsdiagnose, damit
	// "0 ms" von "der Browser sagt nichts" unterscheidbar bleibt.
	const audioInfo = ref(null)
	const frameRate = ref(0)
	const dropoutCount = ref(0)
	const dropoutLostMs = ref(0)

	const effectiveTempoBpm = computed(() => Math.round(baseTempoBpm.value * tempo.value))
	const minTempoBpm = computed(() => Math.round(baseTempoBpm.value * MIN_TEMPO_FACTOR))
	const maxTempoBpm = computed(() => Math.round(baseTempoBpm.value * MAX_TEMPO_FACTOR))

	const latencySmoother = createLatencySmoother()
	const timeSmoother = createTimeSmoother()
	const dropouts = createDropoutCounter()
	const frameMeter = createFrameRateMeter()

	// Zaehlt jeden Abbau (destroy): Ein Aufbau, der nach einem await eine
	// andere Zahl vorfindet, gehoert zu einem Stueck, das nicht mehr offen
	// ist - seit der Setliste wechselt die Partitur im selben Viewer, und ein
	// spaet fertig gewordener Player des alten Stuecks darf die Uhr des neuen
	// nicht ueberschreiben.
	let generation = 0
	let soundFontUrlInFlight = null
	// Das SoundFont der laufenden Wiedergabe - der Export (H1) rendert mit
	// demselben, ohne es ein zweites Mal zu laden.
	let lastSoundFontUrl = null
	// metadata.tracks/parts - für den zweiten resolveMixerChannels()-Aufruf
	// aufgehoben, sobald die echten MIDI-Kanäle bekannt sind.
	let metaTracks = null
	let metaParts = null

	/**
	 * The channels per MIDI track in setup order (midiNotes.js) - spessasynth
	 * lists only channels that play, in the order of their first note, which
	 * puts chord symbols before a melody that starts with a rest.
	 *
	 * @param {?ArrayBuffer} bytes
	 * @return {?Array} null if the file cannot be read; the player's own list then
	 */
	function trackLayoutOf(bytes) {
		try {
			return bytes ? readTrackLayout(bytes) : null
		} catch {
			return null
		}
	}

	/** @param {object} meta `meta.json` von MuseScore */
	function applyMetadata(meta) {
		metaTracks = meta.tracks
		metaParts = meta.parts
		// Vorläufig ohne echte Kanaldaten (der Player ist noch nicht geladen) -
		// resolveMixerChannels() fällt dann auf den Spurindex zurück.
		mixerChannels.value = resolveMixerChannels(metaTracks, metaParts)
		baseTempoBpm.value = meta.tempo || defaultTempoBpm
		tempoGuessed.value = !meta.tempo
	}

	/** @param {object} timeline aus `timing.json` - liefert die Ersatzdauer */
	function useSilentClock(timeline) {
		const lastEventMs = timeline.events.length > 0 ? timeline.events[timeline.events.length - 1].timeMs : 0
		durationMs.value = lastEventMs + DURATION_PADDING_MS
		clock.value = createSilentClock(durationMs.value)
		hasRealPlayer.value = false
	}

	/**
	 * Liest den SoundFont-Abruf gestreamt statt in einem Rutsch, um den
	 * Ladefortschritt zu kennen. `Content-Length` ist bei einer
	 * gleichbleibenden, cachebaren Datei zuverlässig gesetzt; ohne sie bleibt
	 * der Fortschritt bei 0 %, der Abruf funktioniert trotzdem unverändert.
	 *
	 * Bewusst `fetch()` statt `@nextcloud/axios`: die SoundFont-URL ist eine
	 * vom Admin frei konfigurierbare, potenziell fremde Adresse - axios hängt
	 * an jede Anfrage den CSRF-requesttoken-Header an, der dort weder
	 * gebraucht wird noch hin sollte, und erzwingt dadurch unnötig einen
	 * CORS-Preflight.
	 *
	 * @param {string} url
	 * @param {AbortSignal} signal
	 * @param {(percent: number) => void} report Fortschritt 0..100
	 * @return {Promise<ArrayBuffer>}
	 */
	async function fetchSoundFont(url, signal, report) {
		let res = await fetch(url, { signal })
		// 503 with Retry-After: another request is filling the server's
		// SoundFont cache right now (SoundFontService holds a lock so that
		// only one PHP worker downloads it). Waiting for that copy beats a
		// second download of the same 24-40 MB - and beats no sound at all.
		for (let attempt = 0; res.status === 503 && res.headers.get('Retry-After') !== null && attempt < SOUNDFONT_BUSY_RETRIES; attempt++) {
			await abortableDelay(retryAfterMs(res.headers.get('Retry-After'), 10000), signal)
			res = await fetch(url, { signal })
		}
		if (!res.ok) {
			// The app's own route answers with a translated {"error": "…"} -
			// more useful than "HTTP 503". The technical cause is in the
			// server log (SoundFontController).
			const body = await res.json().catch(() => null)
			throw new Error(body?.error || t('Loading the SoundFont failed (HTTP {status}).', { status: res.status }))
		}
		const total = Number(res.headers.get('Content-Length')) || 0
		if (!total || !res.body?.getReader) {
			return res.arrayBuffer()
		}
		const reader = res.body.getReader()
		const chunks = []
		let received = 0
		for (;;) {
			const { done, value } = await reader.read()
			if (done) {
				break
			}
			chunks.push(value)
			received += value.length
			report(Math.round((received / total) * 100))
		}
		const buffer = new Uint8Array(received)
		let offset = 0
		for (const chunk of chunks) {
			buffer.set(chunk, offset)
			offset += chunk.length
		}
		return buffer.buffer
	}

	/**
	 * How soundFontCache starts the fetch of this SoundFont.
	 *
	 * @param {string} url
	 * @return {(report: (percent: number) => void) => {promise: Promise<ArrayBuffer>, abort: () => void}}
	 */
	function startSoundFont(url) {
		return (report) => {
			const controller = new AbortController()
			return {
				promise: fetchSoundFont(url, controller.signal, report),
				abort: () => controller.abort(),
			}
		}
	}

	/**
	 * Starts fetching the SoundFont before the player is built - the session
	 * calls this with the status answer (useScoreSession.load), so the
	 * longest download runs beside the artifacts and pages instead of after
	 * them. useRealPlayer() joins the same fetch (lib/soundFontCache.js).
	 * Nothing to do when the previous score's synthesizer is parked with it.
	 *
	 * @param {string} url
	 */
	function warmSoundFont(url) {
		if (loadedPlayerModule?.hasSpareRig(url)) {
			return
		}
		// Errors are not kept (soundFontCache.js): the player asks again and
		// reports what went wrong.
		soundFontCache.prefetch(url, startSoundFont(url))
	}

	/**
	 * @param {string} midiUrl
	 * @param {string} soundFontUrl
	 * @param {object} timeline Rückfall-Zeitachse für den stummen Modus
	 */
	async function useRealPlayer(midiUrl, soundFontUrl, timeline) {
		lastSoundFontUrl = soundFontUrl
		const own = generation
		const current = () => own === generation
		soundFontLoading.value = true
		soundFontLoadPercent.value = 0
		soundFontUrlInFlight = soundFontUrl
		try {
			// Der Abruf gehoert dem Cache, nicht diesem Aufbau: Ein
			// Stueckwechsel mitten im Laden bricht ihn nicht ab, das naechste
			// Stueck wartet auf denselben (lib/soundFontCache.js). Abbrechen
			// kann nur „ohne Ton weiter" (skipSoundFontLoad).
			const loadSoundFont = () => soundFontCache.get(soundFontUrl, startSoundFont(soundFontUrl), (percent) => {
				if (current()) {
					soundFontLoadPercent.value = percent
				}
			})
			// The previous score's synthesizer still holds this SoundFont
			// (lib/player.js, parkRig()): then neither fetch nor copy it.
			// Otherwise started now, beside the MIDI and the player chunk.
			const soundFontBuffer = loadedPlayerModule?.hasSpareRig(soundFontUrl) ? null : loadSoundFont()
			soundFontBuffer?.catch(() => {})
			const [midiRes, { createPlayer }] = await Promise.all([
				axios.get(midiUrl, { responseType: 'arraybuffer' }),
				preloadPlayer(),
			])
			if (!current()) {
				return
			}
			// Eine Kopie fuer die Partiturfakten, BEVOR der Player das Original
			// bekommt: Er reicht es an sein Worklet weiter, und ein dabei
			// uebertragener Puffer waere hier danach leer.
			midiData.value = midiRes.data.slice(0)
			const player = await createPlayer(midiRes.data, {
				key: soundFontUrl,
				// The parked rig may have gone meanwhile (its time ran out).
				load: () => soundFontBuffer ?? loadSoundFont(),
			}, WORKLET_URL)
			if (!current()) {
				player.destroy?.()
				return
			}
			clock.value = player
			// Ein neuer Player beginnt mit der Mischung der Partitur.
			applied.volumes.clear()
			applied.pans.clear()
			applied.programs.clear()
			player.setTranspose(transpose.value)
			player.setReferencePitch(referencePitch.value)
			hasRealPlayer.value = true
			durationMs.value = player.durationMs
			presetList.value = player.getPresetList() ?? []
			// Jetzt mit den echten Kanälen aus score.mid neu auflösen (siehe
			// mixerLayout.js) - bis hierhin gilt die Index-Näherung aus
			// applyMetadata(), weil das MIDI erst mit dem Player kommt. Ist die
			// Datei nicht lesbar, bleibt die Liste des Players.
			mixerChannels.value = resolveMixerChannels(metaTracks, metaParts, trackLayoutOf(midiData.value) ?? player.getTrackChannels())
		} catch (err) {
			if (!current()) {
				return
			}
			if (err.name === 'AbortError') {
				// "Noten ohne Ton"-Weg - bewusster Nutzerwunsch, kein Fehler.
				playbackError.value = t('Sound loading skipped.')
			} else {
				// SoundFont evtl. nicht erreichbar (falsche URL, CORS, Netzwerk) -
				// Notenansicht bleibt trotzdem nutzbar, nur ohne Ton.
				// eslint-disable-next-line no-console
				console.error('ScoreView: real playback could not be initialised, falling back to silent mode.', err)
				playbackError.value = err.message
			}
			// buildTimeline({events: []}) wäre eine leere Zeitachse: der
			// Transport hätte danach Dauer 0 und die Partitur ließe sich nicht
			// mehr durchfahren. Die echte Timeline steht hier bereits zur
			// Verfügung - sie ist auch im stummen Modus die richtige.
			useSilentClock(timeline)
		} finally {
			if (current()) {
				soundFontLoading.value = false
				soundFontUrlInFlight = null
			}
		}
	}

	/**
	 * "Noten ohne Ton"-Weg: bricht den laufenden Abruf ab und fällt sofort auf
	 * den stummen Platzhalter zurück, statt die restlichen ~40 MB abzuwarten.
	 */
	function skipSoundFontLoad() {
		if (soundFontUrlInFlight) {
			soundFontCache.abort(soundFontUrlInFlight)
		}
	}

	function setNoSoundFontConfigured() {
		playbackError.value = t('No SoundFont is available (see Settings → ScoreView).')
	}

	// --- Transport ----------------------------------------------------------

	async function toggle() {
		if (!clock.value) {
			return
		}
		if (clock.value.isPlaying()) {
			const renderTimeMs = clock.value.getCurrentTimeMs()
			clock.value.pause()
			// Auf die zuletzt GEHOERTE Stelle zurueckstellen, nicht auf die
			// zuletzt gerenderte: Was beim Anhalten noch im Ausgabepuffer
			// stand, wird verworfen - es hat nie geklungen, gaelte aber als
			// gespielt. Ueber Bluetooth sind das bis zu 300 ms, bei
			// Viertel = 120 fast ein Achtel. In der Probe ist das der
			// Unterschied zwischen "noch mal von hier" und einem Neustart
			// hinter der Stelle.
			const gehoertMs = toDisplayTimeMs(renderTimeMs, latencyMs.value, tempo.value)
			if (gehoertMs < renderTimeMs) {
				clock.value.seek(gehoertMs)
			}
			timeSmoother.reset()
		} else {
			await clock.value.play()
		}
	}

	/**
	 * Die Anzeige an eine fremde Zeit haengen (stummes Mitblaettern) oder
	 * wieder loesen.
	 *
	 * @param {?(() => number)} getter Zeit der Leitung in ms, oder null
	 */
	function followTime(getter) {
		externalTime = typeof getter === 'function' ? getter : null
	}

	/** Whether the display hangs on the leader's time - the time loop then keeps running. */
	function hasExternalTime() {
		return externalTime !== null
	}

	function seek(timeMs) {
		clock.value?.seek(timeMs)
		// Nach einem Sprung ist jede Vorhersage aus der alten Position
		// wertlos; ohne das Zuruecksetzen zoege der Cursor sichtbar nach.
		timeSmoother.reset()
	}

	function onSeekInput(event) {
		seek(Number(event.target.value))
	}

	/**
	 * BPM statt Prozent (M8) - rechnet die eingegebene Ziel-BPM in
	 * den internen playbackRate-Faktor um, begrenzt auf denselben
	 * Faktorbereich wie zuvor der Prozent-Regler.
	 *
	 * @param {Event} event
	 */
	function onTempoBpmInput(event) {
		manualTempoChanges.value++
		setTempoBpm(Number(event.target.value))
	}

	/**
	 * Das Tempo in BPM setzen - fuer den Speed-Trainer, der es je
	 * Loop-Durchlauf anhebt. Dieselben Grenzen wie der Regler.
	 *
	 * @param {number} bpm
	 */
	function setTempoBpm(bpm) {
		const factor = baseTempoBpm.value > 0 ? bpm / baseTempoBpm.value : 1
		tempo.value = Math.min(MAX_TEMPO_FACTOR, Math.max(MIN_TEMPO_FACTOR, factor))
		clock.value?.setTempo?.(tempo.value)
	}

	/**
	 * Das Tempo einer Aufnahme wiederherstellen, um sie synchron abzuhoeren
	 * (useRecorder.js): Eine Aufnahme laesst sich nicht strecken, also folgt
	 * der Sequencer ihr. Dieselben Grenzen wie der Regler.
	 *
	 * @param {number} factor
	 */
	function setTempoFactor(factor) {
		tempo.value = Math.min(MAX_TEMPO_FACTOR, Math.max(MIN_TEMPO_FACTOR, Number(factor) || 1))
		clock.value?.setTempo?.(tempo.value)
	}

	/**
	 * Eine eigene Kopie des SoundFonts der Wiedergabe, fuer den Render-Worker
	 * des Uebe-Tracks. Aus dem Cache (lib/soundFontCache.js) - geladen wird
	 * es dafuer nicht noch einmal.
	 *
	 * @return {Promise<?ArrayBuffer>} null ohne geladenes SoundFont
	 */
	async function getSoundFont() {
		if (!lastSoundFontUrl || !soundFontCache.has(lastSoundFontUrl)) {
			return null
		}
		const url = lastSoundFontUrl
		return soundFontCache.get(url, (report) => {
			const controller = new AbortController()
			return { promise: fetchSoundFont(url, controller.signal, report), abort: () => controller.abort() }
		})
	}

	/**
	 * @param {number} semitones -12..12, siehe lib/player.js
	 */
	function setTranspose(semitones) {
		transpose.value = Math.max(-12, Math.min(12, Math.trunc(Number(semitones) || 0)))
		clock.value?.setTranspose?.(transpose.value)
	}

	/**
	 * @param {number} a4 Hz, see lib/referencePitch.js
	 */
	function setReferencePitch(a4) {
		referencePitch.value = normalizeReferencePitch(a4)
		clock.value?.setReferencePitch?.(referencePitch.value)
	}

	/**
	 * Pegel der Begleitung 0..1 (lib/player.js) - im stummen Modus gibt es
	 * keine, dann wirkungslos.
	 *
	 * @param {number} value
	 */
	function setAccompanimentGain(value) {
		clock.value?.setAccompanimentGain?.(value)
	}

	function applyChannelVolumes(volumes) {
		volumes.forEach((v, ch) => applied.volumes.set(ch, v))
		clock.value?.applyChannelVolumes?.(volumes)
	}

	/**
	 * @param {Map<number, number>} pans siehe lib/panLayout.js
	 */
	function applyChannelPans(pans) {
		pans.forEach((v, ch) => applied.pans.set(ch, v))
		clock.value?.applyChannelPans?.(pans)
	}

	function setProgram({ channel, program }) {
		applied.programs.set(channel, program)
		clock.value?.setProgram?.(channel, program)
	}

	/**
	 * Die Mischung, die gerade klingt - je Kanal Lautstaerke (0..127),
	 * Panorama und Instrument (null = wie im MIDI). Every channel has its
	 * volume as soon as the player exists (useMix.js); the fallback only
	 * covers a channel the mix does not know.
	 *
	 * @return {{volumes: Map<number, number>, pans: Map<number, number>, programs: Map<number, ?number>}}
	 */
	function currentMix() {
		const volumes = new Map()
		const pans = new Map()
		const programs = new Map()
		for (const ch of mixerChannels.value) {
			volumes.set(ch.channel, applied.volumes.get(ch.channel) ?? 127)
			pans.set(ch.channel, applied.pans.get(ch.channel) ?? 0)
			programs.set(ch.channel, applied.programs.get(ch.channel) ?? null)
		}
		return { volumes, pans, programs }
	}

	/**
	 * Aktuelle Transportwerte aus der Zeitquelle ziehen - pro Frame gerufen,
	 * und zwar genau einmal (der Glaetter schreibt seinen Zustand fort).
	 *
	 * Hier entstehen die beiden Zeiten: `currentTimeMs` roh von der Audiouhr,
	 * `displayTimeMs` um die Ausgabelatenz zurueckgerechnet und geglaettet.
	 * Nebenher laufen die beiden Zaehler der Betriebsdiagnose mit - sie
	 * brauchen dieselben Werte im selben Takt und wuerden als zweite Schleife
	 * nur denselben Zustand ein zweites Mal abfragen.
	 */
	function sampleTime() {
		if (!clock.value) {
			return
		}
		const nowMs = performance.now()
		const renderTimeMs = clock.value.getCurrentTimeMs()
		currentTimeMs.value = renderTimeMs
		isPlaying.value = clock.value.isPlaying()

		updateLatency()
		// Bei angehaltener Wiedergabe klingt nichts - dann steht der Cursor
		// genau dort, wo es beim Fortsetzen weitergeht (siehe toggle()), und
		// jede Korrektur waere ein Versatz ohne Gegenstueck.
		const rohe = isPlaying.value
			? toDisplayTimeMs(renderTimeMs, latencyMs.value, tempo.value)
			: renderTimeMs
		displayTimeMs.value = isPlaying.value
			? timeSmoother.update(rohe, nowMs, tempo.value)
			: rohe
		if (!isPlaying.value) {
			timeSmoother.reset()
			// Wer selbst spielt, hoert sich selbst - die Zeit der Leitung
			// gilt nur, solange das eigene Geraet still steht.
			const fremd = externalTime?.()
			if (Number.isFinite(fremd)) {
				displayTimeMs.value = Math.min(Math.max(0, fremd), durationMs.value || fremd)
			}
		}

		// Bewusst mit der ROHEN Zeit: Die geglaettete versteckt genau das
		// Stocken, das hier gesucht wird.
		dropouts.update(renderTimeMs, nowMs, isPlaying.value, tempo.value)
		frameMeter.update(nowMs)
		frameRate.value = frameMeter.fps()
		dropoutCount.value = dropouts.count()
		dropoutLostMs.value = dropouts.lostMs()
	}

	/**
	 * Die anzuwendende Ausgabelatenz nachfuehren. Jeden Frame, nicht einmalig:
	 * Der Wert aendert sich, wenn mitten im Betrieb auf Bluetooth-Kopfhoerer
	 * umgeschaltet wird - und genau dann faellt der Versatz auf.
	 */
	function updateLatency() {
		const reports = typeof clock.value?.getLatencyReport === 'function'
		const report = reports ? clock.value.getLatencyReport() : null
		if (reports && !report) {
			// The real player while its context rests (lib/audioIdle.js):
			// nothing sounds, nothing to measure - keep the last value instead
			// of falling back to 0, which would shift the cursor on the next
			// play until the smoothing caught up again.
			return
		}
		if (report) {
			// Only a different report: the diagnostics read it, and a new
			// object every frame marks them stale for nothing.
			if (audioInfo.value?.measuredMs !== report.measuredMs || audioInfo.value?.reportedMs !== report.reportedMs) {
				audioInfo.value = report
			}
			automaticLatencyMs.value = latencySmoother.update(resolveLatencyMs({ measuredMs: report.measuredMs, reportedMs: report.reportedMs }))
		} else {
			// Stummer Platzhalter (silentClock.js): keine Audioausgabe, also
			// auch keine Ausgabelatenz. Der Wert von Hand bleibt trotzdem
			// wirksam - dort steckt nichts Geraetespezifisches drin.
			audioInfo.value = null
			automaticLatencyMs.value = 0
		}
		latencyMs.value = automaticLatencyMs.value + manualOffsetMs.value
	}

	/**
	 * Der Bild/Ton-Abgleich von Hand. Wirkt sofort und wird geraeteweise
	 * gemerkt (siehe AUDIO_OFFSET_STORAGE_KEY).
	 *
	 * @param {number} valueMs
	 */
	function setManualOffsetMs(valueMs) {
		const begrenzt = Math.min(MAX_MANUAL_OFFSET_MS, Math.max(MIN_MANUAL_OFFSET_MS, Math.round(valueMs) || 0))
		manualOffsetMs.value = begrenzt
		// Unstorable (private window) is no reason for a message over the
		// score - the value holds for this session (lib/storage.js).
		writeStored(AUDIO_OFFSET_STORAGE_KEY, String(begrenzt))
	}

	function onManualOffsetInput(event) {
		setManualOffsetMs(Number(event.target.value))
	}

	/**
	 * Der AudioContext der Wiedergabe, solange es einen gibt - fuer den
	 * Metronomklick (lib/metronomeClick.js) und fuer die Betriebsdiagnose.
	 *
	 * @return {?AudioContext}
	 */
	function getAudioContext() {
		return clock.value?.getAudioContext?.() ?? null
	}

	/**
	 * Keep the playback context awake while something besides the sequencer
	 * uses it - microphone, listening back, count-in (lib/audioIdle.js). The
	 * silent clock has no context, so there is nothing to hold.
	 *
	 * @param {string} reason
	 * @return {(() => void) & {ready: Promise<void>}} release
	 */
	function holdAudio(reason) {
		return clock.value?.hold?.(reason) ?? NO_HOLD
	}

	/**
	 * Was auf DIESEM Geraet gemessen wurde - ablesbar im Viewer selbst.
	 *
	 * Ohne diese Anzeige ist jede Aussage ueber ein fremdes Telefon geraten:
	 * "die Spuren synchronisieren nicht sauber" kann heissen, dass die Anzeige
	 * dem Ton vorauslaeuft (dann steht hier eine Latenz, die die Automatik
	 * nicht kennt) oder dass der Ton aussetzt (dann zaehlt hier etwas). Rein
	 * beschreibend - nichts im Viewer verzweigt danach.
	 */
	const audioDiagnostics = computed(() => {
		const context = clock.value?.getAudioContext?.() ?? null
		const report = audioInfo.value
		return {
			hasAudio: context !== null,
			contextState: context?.state ?? null,
			sampleRate: context?.sampleRate ?? null,
			measuredLatencyMs: report?.measuredMs ?? null,
			reportedLatencyMs: report?.reportedMs ?? null,
			automaticLatencyMs: Math.round(automaticLatencyMs.value),
			manualOffsetMs: manualOffsetMs.value,
			appliedLatencyMs: Math.round(latencyMs.value),
			frameRate: frameRate.value,
			dropoutCount: dropoutCount.value,
			dropoutLostMs: dropoutLostMs.value,
		}
	})

	function destroy() {
		// Kein Abbruch des SoundFont-Abrufs: Er fuellt den Cache fuer das
		// naechste Stueck. Nur dieser Aufbau hoert auf, auf ihn zu warten.
		generation++
		soundFontUrlInFlight = null
		// Gibt den AudioContext frei (siehe lib/player.js) - der silentClock
		// hat kein destroy(), daher der Guard.
		clock.value?.destroy?.()
		clock.value = null
		// Nothing of this score sounds any more: the tab gets the browser's
		// default back (lib/audioSession.js). The next score sets it again
		// with its first sound.
		audioSession.reset()
	}

	// A safety net, not the order: the viewer tears playback down
	// explicitly after recording and listening (beforeUnmount/reset), and a
	// forgotten line there must not leave an AudioContext running. Calling
	// destroy() twice does no harm.
	if (getCurrentScope()) {
		onScopeDispose(destroy)
	}

	function reset() {
		currentTimeMs.value = 0
		displayTimeMs.value = 0
		durationMs.value = 0
		isPlaying.value = false
		tempo.value = 1
		// Der Wert von Hand bleibt bewusst stehen: Er gehoert zum GERAET
		// (Ausgabelatenz der Kopfhoerer), nicht zur Partitur. Zurueckgesetzt
		// wird nur, was aus der laufenden Wiedergabe stammt.
		latencyMs.value = manualOffsetMs.value
		automaticLatencyMs.value = 0
		audioInfo.value = null
		frameRate.value = 0
		dropoutCount.value = 0
		dropoutLostMs.value = 0
		latencySmoother.reset()
		timeSmoother.reset()
		dropouts.reset()
		frameMeter.reset()
		hasRealPlayer.value = false
		playbackError.value = ''
		mixerChannels.value = []
		presetList.value = []
		midiData.value = null
		baseTempoBpm.value = defaultTempoBpm
		tempoGuessed.value = false
		soundFontLoading.value = false
		soundFontLoadPercent.value = 0
		metaTracks = null
		metaParts = null
	}

	return {
		currentTimeMs,
		displayTimeMs,
		latencyMs,
		manualOffsetMs,
		automaticLatencyMs,
		audioDiagnostics,
		setManualOffsetMs,
		onManualOffsetInput,
		getAudioContext,
		holdAudio,
		isPlaying,
		hasRealPlayer,
		playbackError,
		tempo,
		baseTempoBpm,
		tempoGuessed,
		effectiveTempoBpm,
		minTempoBpm,
		maxTempoBpm,
		mixerChannels,
		presetList,
		midiData,
		manualTempoChanges,
		soundFontLoading,
		soundFontLoadPercent,
		applyMetadata,
		useSilentClock,
		useRealPlayer,
		skipSoundFontLoad,
		setNoSoundFontConfigured,
		toggle,
		seek,
		followTime,
		hasExternalTime,
		onSeekInput,
		onTempoBpmInput,
		setTempoBpm,
		setTempoFactor,
		transpose,
		setTranspose,
		referencePitch,
		setReferencePitch,
		getSoundFont,
		currentMix,
		setAccompanimentGain,
		applyChannelVolumes,
		applyChannelPans,
		setProgram,
		sampleTime,
		destroy,
		warmSoundFont,
		reset,
	}
}

/**
 * Der zuletzt eingestellte Bild/Ton-Versatz dieses Geraets.
 *
 * Durchweg defensiv: `localStorage` wirft in privaten Fenstern und bei
 * gesperrtem Speicher schon beim LESEN. Ohne den Wert startet der Abgleich
 * bei 0 - die App bleibt exakt so nutzbar, nur muss er neu eingestellt
 * werden.
 *
 * @return {number} ms, 0 wenn nichts Brauchbares gespeichert ist
 */
function leseGespeichertenVersatz() {
	const roh = Number(readStored(AUDIO_OFFSET_STORAGE_KEY))
	if (!Number.isFinite(roh)) {
		return 0
	}
	return Math.min(MAX_MANUAL_OFFSET_MS, Math.max(MIN_MANUAL_OFFSET_MS, Math.round(roh)))
}
