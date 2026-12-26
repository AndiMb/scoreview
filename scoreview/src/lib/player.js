// Echte Wiedergabe im Browser (E1: Synthese statt vorgerendertem MP3 - siehe
// docs/architecture.md). Dünner spessasynth_lib-Wrapper, der dieselbe kleine
// Zeitquellen-Schnittstelle wie lib/silentClock.js erfüllt
// (getCurrentTimeMs/play/pause/seek/isPlaying/addEventListener('seeked'|'wake')),
// damit useScoreSync.js und ScoreViewer.vue nicht wissen müssen, ob gerade
// echte Wiedergabe oder (mangels konfiguriertem SoundFont) der stumme
// Platzhalter läuft. Mute/Solo-Semantik selbst steckt NICHT hier,
// sondern in lib/mixerLayout.js (rein, ohne Synth-Abhängigkeit) - diese
// Datei wendet nur an, was von dort berechnet wird.

import { Sequencer, WorkletSynthesizer } from 'spessasynth_lib'
import { createAudioIdle } from './audioIdle.js'
import { audioSession } from './audioSession.js'
import { soundFontPresets } from './presetList.js'
import { fineTuneCents } from './referencePitch.js'
import { channelsSetUp, pickToneChannel } from './startTone.js'

// MIDI CC7 = Kanal-Lautstärke (General-MIDI-Standard). Mute/Solo werden
// bewusst darüber abgebildet statt über eine synth-interne Mute-API - CC7
// ist auf jedem General-MIDI-kompatiblen SoundFont garantiert vorhanden.
const CC_CHANNEL_VOLUME = 7
// Die Kanaele der General-MIDI-Welt - je einer eigener Ausgang am Worklet.
const MIDI_CHANNELS = 16

// Anfangston: Klavier (GM-Programm 0), unabhaengig vom Instrument der
// Stimme - ein Chorklang „Aah" ist als Stimmton zu weich im Einsatz.
const TONE_PROGRAM = 0
const TONE_VELOCITY = 100
// Obergrenze, falls ein Tipp haengen bleibt: Ein pointerup, das nie
// ankommt (Finger vom Bildschirm gerutscht, Tab gewechselt), laesst den Ton
// sonst endlos klingen.
const TONE_MAX_MS = 8000
// Frist fuer das Einlesen des MIDI im Worklet. Grosszuegig, weil ein
// langsames Geraet nicht an ihr scheitern soll - sie faengt nur den Fall, in
// dem nie eine Antwort kommt.
const SONG_LOAD_TIMEOUT_MS = 30_000

/**
 * How long a parked rig waits for the next score once nobody uses it. A set
 * list hands it on at once; this covers closing one score in Files and
 * opening the next - in a concert, seconds apart. A suspended context costs
 * no audio processing while it waits, only the memory of the SoundFont.
 */
const SPARE_KEEP_MS = 120_000

/**
 * The audio rig of the last score, parked for the next one - or null.
 *
 * Measured on a set list switch at 4x CPU throttling: a new AudioContext,
 * loading the worklet module (743 KB) and copying, transferring and parsing
 * the 40 MB SoundFont again cost 1.1-1.9 s between "pages shown" and
 * "sound ready", for a synthesizer that ends up exactly as it was. Kept per
 * page, keyed by the SoundFont's address: a different SoundFont is a
 * different rig. At most one is parked, so a tab never holds more than two
 * AudioContexts (the playing one does not exist while this one waits).
 *
 * @type {?{key: string, context: AudioContext, synth: object, sequencer: object, master: GainNode, panners: Array, locked: Set<string>, presetLocked: Set<number>, timer: ?number}}
 */
let spare = null

/**
 * Whether createPlayer() would reuse a parked rig for this SoundFont - the
 * caller then need not fetch (or copy) the SoundFont at all.
 *
 * @param {string} key the SoundFont's address
 * @return {boolean}
 */
export function hasSpareRig(key) {
	return spare !== null && spare.key === key && spare.context.state !== 'closed'
}

/** Closes a parked rig now - the viewer is gone, or another SoundFont came. */
export function releaseSpareRig() {
	if (spare === null) {
		return
	}
	const rig = spare
	spare = null
	clearTimeout(rig.timer)
	closeRig(rig)
}

/**
 * Parks a rig for the next score, back in the state a new one starts in:
 * nothing sounding, no locks (setController(), setProgram()), controllers
 * and programs reset, full accompaniment gain, normal speed.
 *
 * @param {object} rig
 * @param {number} keepMs
 */
function parkRig(rig, keepMs) {
	releaseSpareRig()
	try {
		const { synth, sequencer } = rig
		sequencer.pause()
		sequencer.playbackRate = 1
		sequencer.eventHandler.removeEvent('timeChange', 'scoreview-player-time')
		sequencer.eventHandler.removeEvent('songChange', 'scoreview-player-init')
		synth.stopAll(true)
		// Unlock first: a locked controller or program survives reset() -
		// that is what the locks are for (see setController()).
		for (const entry of rig.locked) {
			const [channel, controller] = entry.split(':').map(Number)
			synth.midiChannels?.[channel]?.lockController(controller, false)
		}
		for (const channel of rig.presetLocked) {
			synth.midiChannels?.[channel]?.setSystemParameter('presetLock', false)
		}
		rig.locked.clear()
		rig.presetLocked.clear()
		synth.reset()
		// Transposition and reference pitch are system parameters, which
		// reset() is not documented to touch. The next score sets its own
		// (setTranspose(), setReferencePitch()); until it does, it must not
		// sound in the previous score's key or tuning.
		synth.setSystemParameter('keyShift', 0)
		synth.setSystemParameter('fineTune', 0)
		rig.master.gain.cancelScheduledValues(0)
		rig.master.gain.value = 1
		rig.panners.forEach((path) => path.panner.pan.setValueAtTime(0, 0))
		rig.context.suspend().catch(() => {})
	} catch {
		// A rig that does not reset cleanly is not worth keeping.
		closeRig(rig)
		return
	}
	rig.timer = setTimeout(() => {
		if (spare === rig) {
			releaseSpareRig()
		}
	}, keepMs)
	spare = rig
}

/** @param {object} rig */
function closeRig(rig) {
	try {
		rig.synth?.disconnect(rig.master)
		rig.panners.forEach((path) => {
			path.panner.disconnect()
			path.inverter.disconnect()
		})
		rig.master?.disconnect()
	} catch {
		// Closing the context below releases everything anyway.
	}
	rig.context.close().catch(() => {})
}

/**
 * Context, worklet, synthesizer with the SoundFont, sequencer and the output
 * chain - everything of the player that does not depend on the score.
 *
 * @param {string} key
 * @param {ArrayBuffer} soundFontArrayBuffer
 * @param {string} workletUrl
 * @return {Promise<object>}
 */
async function buildRig(key, soundFontArrayBuffer, workletUrl) {
	const context = new AudioContext()
	// Scheitert der Aufbau irgendwo dazwischen (Worklet nicht ladbar,
	// SoundFont kaputt), gehoert der Kontext niemandem mehr -
	// ohne das close() hielte der Tab ihn samt Audio-Thread bis zum Schliessen,
	// und Browser deckeln die Zahl gleichzeitiger AudioContexts.
	let synth
	let master
	const panners = []
	try {
		await context.audioWorklet.addModule(workletUrl)
		synth = new WorkletSynthesizer(context)
		// Ein Regler fuer die ganze Begleitung, vor dem Ausgang: Eine eigene
		// Aufnahme laeuft wahlweise mit oder ohne Begleitung, mit getrennten
		// Pegeln. Das Metronom haengt bewusst NICHT daran - es
		// soll auch zu hoeren sein, wenn die Begleitung schweigt.
		master = context.createGain()
		master.connect(context.destination)
		synth.connect(master)
		// „Meine Stimme im Stereobild" haengt HINTER dem Synthesizer, nicht an
		// CC10: Gemessen am Abgriff je Kanal liess CC10 selbst ganz aussen (0/127)
		// bei den Chorstimmen des SoundFonts noch ein Drittel auf der anderen Seite
		// - deren Samples sind selbst stereo, CC10 verschiebt nur die Balance. Ein
		// StereoPannerNode auf dem eigenen Ausgang des Kanals legt beide Seiten
		// wirklich auf ein Ohr, und er steht ausserhalb des Sequencers, den ein
		// Suchlauf zuruecksetzt (siehe setController). Der Hall und Chorus aller
		// Stimmen bleiben in der Mitte.
		//
		// Since spessasynth 4.4 output 0 carries the finished mix (dry channels
		// plus effects) and the per-channel outputs are dry copies beside it, no
		// longer parts of a sum. So a panned channel is re-placed instead of
		// routed: its dry copy is subtracted from the mix (gain -1) and added
		// back through the panner. For a stereo input a StereoPannerNode at 0
		// passes both sides unchanged, so at the centre the two paths cancel
		// exactly - which is why they are only wired while a channel is panned
		// (repan()), and an unpanned score costs no extra node.
		for (let channel = 0; channel < MIDI_CHANNELS; channel++) {
			const panner = context.createStereoPanner()
			const inverter = context.createGain()
			inverter.gain.value = -1
			panner.connect(master)
			inverter.connect(master)
			panners.push({ panner, inverter, wired: false })
		}
		await synth.soundBankManager.addSoundBank(soundFontArrayBuffer, 'main')
		await synth.isReady
		const sequencer = new Sequencer(synth, { skipToFirstNoteOn: false })
		return { key, context, synth, sequencer, master, panners, locked: new Set(), presetLocked: new Set(), timer: null }
	} catch (err) {
		context.close().catch(() => {})
		throw err
	}
}

/**
 * @param {ArrayBuffer} midiArrayBuffer
 * @param {{key: string, load: () => Promise<ArrayBuffer>}} soundFont the
 *   SoundFont's address and how to get its bytes - only called when no
 *   parked rig for that address can be reused (hasSpareRig())
 * @param {string} workletUrl address of spessasynth's AudioWorklet processor
 *   (workletUrl.js) - passed in, so this module needs no Nextcloud router
 */
export async function createPlayer(midiArrayBuffer, soundFont, workletUrl) {
	// Read before the sequencer gets the buffer - see startTone.js.
	const setUpChannels = channelsSetUp(midiArrayBuffer)
	let rig
	if (hasSpareRig(soundFont.key)) {
		rig = spare
		spare = null
		clearTimeout(rig.timer)
	} else {
		releaseSpareRig()
		rig = await buildRig(soundFont.key, await soundFont.load(), workletUrl)
	}
	const { context, synth, sequencer, master, panners } = rig
	try {
		// loadNewSongList lädt/parst asynchron (Worklet-intern) - ohne auf
		// 'songChange' zu warten, wäre sequencer.duration beim Verlassen dieser
		// Funktion noch nicht verlässlich (0 oder veraltet - bei einem
		// weitergereichten Sequencer die des vorigen Stuecks).
		// Mit Frist: Ein MIDI, das das Worklet nicht parsen kann, meldet sich
		// nie - ohne Frist bliebe die Ladeanzeige fuer immer stehen.
		const loaded = new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('MIDI could not be loaded.')), SONG_LOAD_TIMEOUT_MS)
			sequencer.eventHandler.addEvent('songChange', 'scoreview-player-init', () => {
				clearTimeout(timer)
				resolve()
			})
		})
		sequencer.loadNewSongList([{ binary: midiArrayBuffer }])
		await loaded
	} catch (err) {
		closeRig(rig)
		throw err
	}
	let destroyed = false

	const seekedListeners = new Set()
	// Gemessen: `sequencer.currentTime = x` schickt nur eine Nachricht ans
	// Worklet. Bis dessen Antwort (`timeChange`) da ist, meldet der Getter
	// weiter die ALTE Stelle - wer direkt nach einem Suchlauf die Zeit liest,
	// liest Vergangenes. Die eigene Aufnahme richtet sich an genau dieser
	// Zeit aus (useRecorder.js) und wartet deshalb auf dieses Ereignis.
	const timeChangeListeners = new Set()
	// Everything that moves the time: play, pause, seek, tempo, and the
	// moment a seek has really landed (timeChange). The viewer's time loop
	// sleeps while stopped and is woken through this (lib/timeLoopWake.js) -
	// announced here, at the one place every movement passes, rather than by
	// each of the many callers.
	const wakeListeners = new Set()
	const announceWake = () => wakeListeners.forEach((cb) => cb())
	sequencer.eventHandler.addEvent('timeChange', 'scoreview-player-time', () => {
		timeChangeListeners.forEach((cb) => cb())
		announceWake()
	})
	// Der gerade klingende Anfangston: {channel, pitch, timer} oder null.
	let tone = null
	// The chord held while wait mode waits for a note (holdChord()).
	let held = []
	// The context rests while nothing sounds and nobody holds it
	// (lib/audioIdle.js) - a sounding start tone counts as playing.
	const idle = createAudioIdle({
		isPlaying: () => !sequencer.paused || tone !== null || held.length > 0,
		suspend: () => context.suspend(),
		// Every sound on this context wakes it here - play, start tone,
		// count-in, listening back, the microphone's hold (issue #23).
		resume: () => {
			audioSession.forPlayback()
			return context.resume()
		},
	})

	// Bewusst die ROHE Zeit der Audiouhr, ohne Latenzausgleich: Sie ist die
	// Bezugsgroesse fuer alles, was gegen dieselbe Uhr terminiert (Metronom)
	// oder springt (Loop, seek). Der Ausgleich fuer die Anzeige passiert eine
	// Ebene hoeher, in usePlayback.js - warum das so getrennt sein MUSS, steht
	// im Kopfkommentar von lib/playbackTime.js.
	function getCurrentTimeMs() {
		return sequencer.currentTime * 1000
	}

	/**
	 * Wie weit das, was man hoert, hinter dem zurueckliegt, was die Audiouhr
	 * sagt - in ms.
	 *
	 * `getOutputTimestamp().contextTime` ist die Position des Stroms, den das
	 * Ausgabegeraet GERADE AUSGIBT, `currentTime` die des zuletzt gerenderten.
	 * Die Differenz ist die Ausgabelatenz, gemessen statt deklariert - und es
	 * ist dieselbe Groesse, mit der die Media-Pipeline des Browsers ein
	 * `<video>` an den Ton haengt (weshalb ein YouTube-Video ueber
	 * Bluetooth-Kopfhoerer lippensynchron bleibt und diese App es bis dahin
	 * nicht war).
	 *
	 * Beide Werte zurueckgeben statt nur den besseren: `getOutputTimestamp()`
	 * ist nicht ueberall implementiert und liefert dann konstant 0 - die
	 * Entscheidung, welcher Wert taugt, faellt in playbackTime.js, wo sie
	 * ohne AudioContext testbar ist.
	 *
	 * @return {{measuredMs: ?number, reportedMs: number}}
	 */
	function getLatencyReport() {
		// A resting context reports nothing useful - the caller keeps the
		// last value (usePlayback.updateLatency).
		if (context.state !== 'running') {
			return null
		}
		let measuredMs = null
		try {
			const timestamp = context.getOutputTimestamp?.()
			if (timestamp && Number.isFinite(timestamp.contextTime)) {
				measuredMs = (context.currentTime - timestamp.contextTime) * 1000
			}
		} catch {
			// Manche Implementierungen werfen, solange der Context noch nicht
			// laeuft. Kein Grund, die Wiedergabe zu stoeren - dann gilt der
			// gemeldete Wert.
			measuredMs = null
		}
		return {
			measuredMs,
			reportedMs: ((context.baseLatency ?? 0) + (context.outputLatency ?? 0)) * 1000,
		}
	}

	/**
	 * Der AudioContext der Wiedergabe - fuer den Metronomklick, damit Klick
	 * und Musik durch DIESELBE Pufferkette gehen (siehe lib/metronomeClick.js).
	 *
	 * @return {AudioContext}
	 */
	function getAudioContext() {
		return context
	}

	function isPlaying() {
		return !sequencer.paused
	}

	/**
	 * Lautstaerke der Begleitung, 0..1 - fuer Aufnahme und Abhoeren
	 * (useRecorder.js). Weich gesetzt, damit das Umschalten nicht knackt.
	 *
	 * @param {number} value
	 */
	function setAccompanimentGain(value) {
		if (destroyed) {
			return
		}
		const v = Math.min(1, Math.max(0, Number(value) || 0))
		master.gain.setTargetAtTime(v, context.currentTime, 0.01)
	}

	async function play() {
		if (destroyed) {
			return
		}
		// AudioContext startet in vielen Browsern suspendiert, bis eine
		// Nutzerinteraktion vorliegt (Autoplay-Policy) - play() wird nur über
		// einen Klick ausgelöst (ScoreViewer.vue), erfüllt diese Bedingung
		// also garantiert.
		await idle.wake()
		// Closed while the context woke: the rig is parked or already plays
		// the next score.
		if (destroyed) {
			return
		}
		// Before the sequencer, whoever pressed play: it strikes the paused
		// notes again, and a release after that would cut exactly those.
		releaseChord()
		sequencer.play()
		announceWake()
	}

	function pause() {
		if (destroyed) {
			return
		}
		sequencer.pause()
		idle.settle()
		announceWake()
	}

	function seek(ms) {
		if (destroyed) {
			return
		}
		sequencer.currentTime = ms / 1000
		seekedListeners.forEach((cb) => cb())
		announceWake()
	}

	/**
	 * Keep the context awake - for everything that sounds or listens through
	 * it besides the sequencer: microphone, listening back, count-in.
	 *
	 * @param {string} reason
	 * @return {(() => void) & {ready: Promise<void>}} release
	 */
	function hold(reason) {
		return idle.hold(reason)
	}

	function addEventListener(type, cb) {
		if (type === 'seeked') {
			seekedListeners.add(cb)
		} else if (type === 'timechange') {
			timeChangeListeners.add(cb)
		} else if (type === 'wake') {
			wakeListeners.add(cb)
		}
	}

	function removeEventListener(type, cb) {
		if (type === 'seeked') {
			seekedListeners.delete(cb)
		} else if (type === 'timechange') {
			timeChangeListeners.delete(cb)
		} else if (type === 'wake') {
			wakeListeners.delete(cb)
		}
	}

	// Tempo: ein globaler Faktor auf playbackRate. sequencer.currentTime bleibt
	// dabei auf der Original-Zeitachse der Partitur (kein manuelles Umrechnen
	// in useScoreSync.js nötig, "Tempo-unabhängig rechnen") - das ist
	// Sequencer-Verhalten, kein von uns nachgebautes; siehe player.live-test.md
	// für den Verifikationsweg.
	function setTempo(factor) {
		if (destroyed) {
			return
		}
		sequencer.playbackRate = factor
		announceWake()
	}

	function getTempo() {
		return sequencer.playbackRate
	}

	/**
	 * Transposition des Klangs in Halbtoenen (H6). Das Notenbild bleibt
	 * stehen - das sagt die Oberflaeche dazu.
	 *
	 * Bewusst die GLOBALE Systemeinstellung, nicht `keyShift` je Kanal:
	 * Gemessen setzt der Reset beim Suchlauf die kanalweise auf 0 zurueck
	 * (resetAllControllers), die globale bleibt stehen - ohne Sperre wie bei
	 * den Controllern, und Schlagzeugkanaele laesst sie von selbst aus. Weil
	 * sie im Synthesizer wirkt, klingen auch Anfangston und Testton
	 * transponiert, ohne dass jemand die Tonhoehe umrechnet.
	 *
	 * @param {number} semitones -12..12
	 */
	function setTranspose(semitones) {
		if (destroyed) {
			return
		}
		const n = Math.max(-12, Math.min(12, Math.trunc(Number(semitones) || 0)))
		synth.setSystemParameter('keyShift', n)
	}

	/**
	 * Play at reference a' (lib/referencePitch.js). The global fine tune for
	 * the same reasons as setTranspose(): it survives seeks, drums ignore it,
	 * and the start tone moves along.
	 *
	 * @param {number} a4 Hz
	 */
	function setReferencePitch(a4) {
		if (destroyed) {
			return
		}
		synth.setSystemParameter('fineTune', fineTuneCents(a4))
	}

	/**
	 * Einen Controller setzen und gegen den Sequencer verriegeln.
	 *
	 * Gemessen: Jeder Suchlauf - und damit jeder Loop-Ruecksprung - setzt den
	 * Synthesizer zurueck (`setTimeTo()` in spessasynth_core ruft
	 * `synth.reset()`) und spielt danach die Controller aus dem MIDI bis zur
	 * Zielstelle nach. MuseScore schreibt CC7 und CC10 an den Anfang jeder
	 * Spur; ohne Sperre stand ein stummgeschalteter Kanal nach dem ersten
	 * Suchlauf wieder auf 100 - im Loop hiesse das: Mute, Solo, „Meine Stimme"
	 * und das Stereobild waeren nach dem ersten Durchlauf weg. Ein gesperrter
	 * Controller uebersteht den Reset (resetChannelInternal ueberspringt ihn)
	 * und ignoriert die Werte aus dem MIDI.
	 *
	 * Erst entsperren, dann setzen, dann wieder sperren - sonst prallte der
	 * neue Wert an der eigenen Sperre ab. Alle drei Nachrichten laufen ueber
	 * denselben Port und kommen in dieser Reihenfolge an.
	 *
	 * @param {number} channel
	 * @param {number} controller
	 * @param {number} value 0-127
	 * @param {boolean} lock danach gesperrt lassen
	 */
	function setController(channel, controller, value, lock) {
		if (destroyed) {
			return
		}
		const midiChannel = synth.midiChannels?.[channel]
		midiChannel?.lockController(controller, false)
		synth.controllerChange(channel, controller, value)
		if (lock) {
			midiChannel?.lockController(controller, true)
			// Remembered for parkRig(): the next score must not inherit it.
			rig.locked.add(`${channel}:${controller}`)
		}
	}

	/**
	 * @param {Map<number, number>} effectiveVolumes channel -> 0-127, siehe mixerLayout.js
	 */
	function applyChannelVolumes(effectiveVolumes) {
		for (const [channel, volume] of effectiveVolumes) {
			setController(channel, CC_CHANNEL_VOLUME, volume, true)
		}
	}

	/**
	 * Das Stereobild aus lib/panLayout.js anwenden. Die Mitte (0) laesst das
	 * Panorama der Partitur selbst unberuehrt - das steckt im MIDI (CC10) und
	 * wirkt davor.
	 *
	 * @param {Map<number, number>} pans channel -> -1 (links) .. 1 (rechts)
	 */
	function applyChannelPans(pans) {
		if (destroyed) {
			return
		}
		for (const [channel, pan] of pans) {
			const path = panners[channel]
			if (path) {
				path.panner.pan.setValueAtTime(Math.min(1, Math.max(-1, pan)), context.currentTime)
				repan(channel, path, pan !== 0)
			}
		}
	}

	/**
	 * Wires or unwires a channel's re-placement path (see createPlayer). Both
	 * connections change in the same task, so the audio thread sees them
	 * together and never the mix with only one half.
	 *
	 * @param {number} channel
	 * @param {{panner: StereoPannerNode, inverter: GainNode, wired: boolean}} path
	 * @param {boolean} wired
	 */
	function repan(channel, path, wired) {
		if (path.wired === wired) {
			return
		}
		if (wired) {
			synth.connectChannel(path.panner, channel)
			synth.connectChannel(path.inverter, channel)
		} else {
			synth.disconnectChannel(path.panner, channel)
			synth.disconnectChannel(path.inverter, channel)
		}
		path.wired = wired
	}

	/**
	 * Ob es einen Kanal fuer den Anfangston gibt - siehe startTone.js.
	 *
	 * @return {boolean}
	 */
	function canPlayTone() {
		return pickToneChannel([...getTrackChannels(), setUpChannels]) !== null
	}

	/**
	 * Den Anfangston anschlagen. Er klingt, bis stopTone() kommt, laengstens
	 * TONE_MAX_MS. Laeuft durch dieselbe Ausgabekette wie die Musik - gleiche
	 * Latenz, gleiche Lautstaerke - und aendert weder Position noch
	 * Wiedergabezustand.
	 *
	 * @param {number|number[]} pitch MIDI-Tonhoehe, klingend - or several at
	 *   once: a step through the score (lib/noteStep.js) sounds the chord
	 * @return {Promise<boolean>} false, wenn kein Kanal frei ist
	 */
	async function startTone(pitch) {
		if (destroyed) {
			return false
		}
		stopTone()
		const channel = pickToneChannel([...getTrackChannels(), setUpChannels])
		if (channel === null) {
			return false
		}
		// Bei gestoppter Wiedergabe kann der Context noch suspendiert sein
		// (Autoplay-Policy) - der Druck auf den Knopf ist die Nutzergeste,
		// die ihn wecken darf.
		await idle.wake()
		// As in play(): the rig may belong to the next score by now.
		if (destroyed) {
			return false
		}
		// Der Programmwechsel jedes Mal: Ein Suchlauf setzt den Kanal zurueck
		// (siehe setController), und ein spaeter geladenes Stueck koennte ihn
		// benutzen.
		synth.programChange(channel, TONE_PROGRAM)
		const pitches = Array.isArray(pitch) ? pitch : [pitch]
		for (const p of pitches) {
			synth.noteOn(channel, p, TONE_VELOCITY)
		}
		const timer = setTimeout(stopTone, TONE_MAX_MS)
		tone = { channel, pitches, timer }
		return true
	}

	function stopTone() {
		if (!tone) {
			return
		}
		clearTimeout(tone.timer)
		for (const p of tone.pitches) {
			synth.noteOff(tone.channel, p)
		}
		tone = null
	}

	/**
	 * Hold the accompaniment while playback is paused - for wait mode (C2),
	 * which stops before a note of my part and lets the singer search for it
	 * against the harmony instead of in silence.
	 *
	 * Measured in spessasynth_core: pause() switches every note off, and
	 * play() strikes the notes that were sounding again
	 * (`retriggerPausedNotes`). Holding is therefore done here, on the same
	 * channels and with their instruments and mixer volumes, and released
	 * before play() - which then strikes them anew, as it would anyway.
	 *
	 * @param {Array<{channel:number, pitch:number, velocity:number}>} notes as the synthesizer plays them (untransposed)
	 */
	function holdChord(notes) {
		if (destroyed) {
			return
		}
		releaseChord()
		if (!notes?.length) {
			return
		}
		// Not awaited: a releaseChord() arriving meanwhile would find nothing
		// to release and leave the chord hanging. The messages queue in the
		// worklet's port in order, and the microphone keeps the context
		// awake in wait mode anyway.
		idle.wake().catch(() => {})
		for (const n of notes) {
			synth.noteOn(n.channel, n.pitch, n.velocity)
		}
		held = notes
	}

	function releaseChord() {
		for (const n of held) {
			synth.noteOff(n.channel, n.pitch)
		}
		held = []
	}

	/**
	 * Das Instrument eines Kanals aus dem Mixer - verriegelt wie die
	 * Controller in setController(), aus demselben Grund: Der Reset beim
	 * Suchlauf setzt auch das Programm zurueck (resetChannelInternal endet
	 * mit programChange(0)), und danach spielt der Sequencer den
	 * Programmwechsel aus dem MIDI nach. Ohne Sperre klang die gewaehlte
	 * Trompete nach dem ersten Suchlauf oder Loop-Ruecksprung wieder als das
	 * Instrument der Partitur. Die Sperre (`presetLock`) laesst jeden
	 * Programmwechsel abprallen, auch den des Resets.
	 *
	 * @param {number} channel
	 * @param {number} programNumber GM-Programm 0-127
	 */
	function setProgram(channel, programNumber) {
		if (destroyed) {
			return
		}
		const midiChannel = synth.midiChannels?.[channel]
		midiChannel?.setSystemParameter('presetLock', false)
		synth.programChange(channel, programNumber)
		midiChannel?.setSystemParameter('presetLock', true)
		rig.presetLocked.add(channel)
	}

	/** Vom geladenen SoundFont tatsächlich angebotene Instrumente ("Auswahl aus dem SoundFont"). */
	function getPresetList() {
		return soundFontPresets(synth.presetList)
	}

	/**
	 * Die tatsächlich verwendeten MIDI-Kanäle je Spur, in Dokumentreihenfolge -
	 * aus dem geladenen MIDI selbst gelesen
	 * (`sequencer.midiData.tracks[].channels`, spessasynth_core), NICHT aus
	 * einer Index-Annahme. Grund: an duckwerk.mscz gemessen vergibt MuseScores
	 * MIDI-Export Kanäle nicht in Track-Reihenfolge (Sopran/Alt/Tenor/Bariton/
	 * Bass landeten auf Kanal 0/2/3/1/6, nicht 0-4) - siehe mixerLayout.js für
	 * die Konsequenz. `sequencer.midiData.tracks[i].events` ist zwar absichtlich
	 * leer (siehe spessasynth_lib-Typdefinition), `.channels` bleibt aber
	 * gefüllt.
	 *
	 * @return {number[][]} pro Spur die Menge ihrer MIDI-Kanäle (meist genau einer)
	 */
	function getTrackChannels() {
		return (sequencer.midiData?.tracks ?? []).map((track) => [...(track.channels ?? [])])
	}

	/**
	 * Ends this score's playback. The rig is parked for the next score
	 * (parkRig()) unless `keep` is false - then the context is closed.
	 *
	 * @param {{keep?: boolean, keepMs?: number}} [options]
	 */
	function destroy({ keep = true, keepMs = SPARE_KEEP_MS } = {}) {
		if (destroyed) {
			return
		}
		idle.destroy()
		wakeListeners.clear()
		seekedListeners.clear()
		timeChangeListeners.clear()
		stopTone()
		releaseChord()
		destroyed = true
		sequencer.pause()
		panners.forEach((path, channel) => repan(channel, path, false))
		if (keep) {
			parkRig(rig, keepMs)
		} else {
			closeRig(rig)
		}
	}

	// Until somebody plays, nothing sounds: a score opened only for reading
	// lets its context rest right away instead of after the first pause.
	idle.settle()

	return {
		getCurrentTimeMs,
		getLatencyReport,
		getAudioContext,
		isPlaying,
		play,
		pause,
		seek,
		hold,
		addEventListener,
		removeEventListener,
		get durationMs() {
			return sequencer.duration * 1000
		},
		// Siehe timeChangeListeners: Nach seek() stimmt getCurrentTimeMs()
		// erst mit dem Ereignis 'timechange' (der stumme Platzhalter springt
		// sofort und kennt es nicht).
		seekIsAsync: true,
		setTempo,
		getTempo,
		setTranspose,
		setReferencePitch,
		setAccompanimentGain,
		applyChannelVolumes,
		applyChannelPans,
		canPlayTone,
		startTone,
		holdChord,
		releaseChord,
		stopTone,
		setProgram,
		getPresetList,
		getTrackChannels,
		destroy,
	}
}
