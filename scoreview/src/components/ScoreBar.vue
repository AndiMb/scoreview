<template>
	<!--
		Eingefahrene Leiste: Im Vollbild oder auf knappem Platz (Telefon quer)
		zieht sie sich zusammen, solange sie niemand braucht - waehrend der
		Wiedergabe, im Aufführungsmodus, beim Folgen (lib/barCollapse.js) -
		auf dem Notenstaender zaehlt jede Zeile Noten. Bewusst NICHT ganz
		ausgeblendet mit "Tippen holt sie zurueck": Ein Tipp auf die Partitur
		springt bereits an die getippte Note (onNoteClick im Viewer), zwei
		Bedeutungen fuer dieselbe Geste waeren ein Fehler. Die Linie ist
		eindeutig anzutippen und verraet weiter die Position.
	-->
	<button
		v-if="collapsed"
		type="button"
		class="scoreview-bar-line"
		:aria-label="t('Show playback controls')"
		:title="t('Show playback controls')"
		@click="$emit('show')">
		<LiveValue v-slot="{ value }" :get="readProgress">
			<!--
				Ein SVG-Rechteck statt einer Breite im style-Attribut: Die Linie
				waechst in jedem Bild, und in Files kostet jede Aenderung eines
				style-Attributs eine Stil-Neuberechnung ueber den ganzen Baum
				(siehe ScorePage.vue, Cursor) - ein SVG-Attribut nicht.
			-->
			<svg
				class="scoreview-bar-line-fill"
				viewBox="0 0 100 1"
				preserveAspectRatio="none"
				aria-hidden="true">
				<rect :width="Math.round(value * 10) / 10" height="1" />
			</svg>
		</LiveValue>
	</button>
	<!--
		EINE Leiste, und zwar ausserhalb des Scroll-Bereichs. Als
		Geschwister eines eigenen Scroll-Elements ist "wegscrollen"
		strukturell unmoeglich - und der z-index-Wettlauf gegen die
		SVG-Seiten entfaellt.

		Zwei Streifen statt einer Knopfreihe: Auf Telefonbreite
		brauchte die volle Reihe rechnerisch ~780px (14 Bedienelemente
		bei 44px Touch-Zielgroesse) und brach damit auf drei Zeilen um -
		dauerhaft rund 18% der Bildschirmhoehe, auch im Vollbild.
		Draussen bleibt jetzt nur, was waehrend des Singens gebraucht
		wird; die Werkzeuge kommen auf Abruf. Auf breiten Schirmen
		stehen beide Streifen nebeneinander, dort aendert sich nichts.

		Die Knoepfe selbst kommen als Slots aus dem Viewer - dort sind sie
		verdrahtet. Hier steht nur, WIE die Leiste steht.

		Ob breit oder kompakt, entscheidet der Platz im Transport
		(lib/barFit.js): Laeuft sein Inhalt ueber, meldet die Leiste das
		(`overflow`) und wird kompakt - noch bevor der Ueberlauf gezeichnet
		wird, der sonst unter den Werkzeugen laege.
	-->
	<div
		v-else
		:ref="setBarEl"
		class="scoreview-bar"
		:class="{ 'scoreview-bar--compact': compact }"
		@pointerdown="$emit('activity')">
		<div :ref="setTransportEl" class="scoreview-bar-transport">
			<slot name="transport" />
			<!--
				Der Zugang zu den Werkzeugen auf schmalen Schirmen. Der
				Punkt daran ist nicht Zierde: Laeuft das Metronom oder
				ist ein Loop aktiv, muss das sichtbar bleiben, ohne das
				Menue zu oeffnen - sonst sucht jemand mitten in der
				Probe nach einem Klick, den er nicht abstellen kann.
			-->
			<NcButton
				v-if="compact"
				class="scoreview-more"
				:pressed="toolsOpen"
				:aria-label="t('Tools')"
				:title="t('Tools')"
				@click="$emit('update:toolsOpen', !toolsOpen)">
				<template #icon>
					<span class="scoreview-more-icon">
						<DotsHorizontal :size="20" />
						<span v-if="anyToolActive && !toolsOpen" class="scoreview-more-dot" />
					</span>
				</template>
			</NcButton>
		</div>
		<div v-if="!compact || toolsOpen" class="scoreview-bar-tools">
			<slot name="tools" />
		</div>
	</div>
</template>

<script>
import NcButton from '@nextcloud/vue/components/NcButton'
import DotsHorizontal from 'vue-material-design-icons/DotsHorizontal.vue'
import LiveValue from './LiveValue.vue'
import { translate } from '../l10n.js'

export default {
	name: 'ScoreBar',

	components: {
		DotsHorizontal,
		LiveValue,
		NcButton,
	},

	props: {
		// Die Gestalt der Leiste - gerechnet in useBarLayout.js.
		collapsed: {
			type: Boolean,
			required: true,
		},

		compact: {
			type: Boolean,
			required: true,
		},

		// Werkzeuge auf schmalen Schirmen ausgeklappt, als v-model:toolsOpen.
		toolsOpen: {
			type: Boolean,
			required: true,
		},

		// Ob irgendein Werkzeug aktiv ist - der Punkt am „Mehr"-Knopf.
		anyToolActive: {
			type: Boolean,
			required: true,
		},

		// Die Position in Prozent als FUNKTION: Sie aendert sich in jedem
		// Frame und wird nur von LiveValue gelesen (siehe dort).
		readProgress: {
			type: Function,
			required: true,
		},
	},

	// `show`: die eingefahrene Linie wurde angetippt. `activity`: in der
	// Leiste wurde bedient - die Ruhefrist bis zum Einfahren beginnt neu.
	// `overflow`: ob der Transport der BREITEN Leiste ueberlaeuft
	// (useBarLayout.reportOverflow). `height`: die Hoehe der stehenden Leiste
	// (useBarLayout.reportHeight).
	emits: ['show', 'activity', 'update:toolsOpen', 'overflow', 'height'],

	// Neu gerendert heisst oft: anderer Inhalt (Mikrofonanzeige,
	// Auffuehrungsmodus, der Versuch in breiter Gestalt). Die Slots rendern
	// hier, ihre Abhaengigkeiten zaehlen also zu dieser Komponente - und der
	// ResizeObserver meldet sich nur, wenn sich die GROESSE des Streifens
	// aendert, nicht sein Inhalt. Gemessen wird im naechsten Frame vor dem
	// Zeichnen, einmal fuer alle Neurenderungen bis dahin: Direkt in updated()
	// gelesen, erzwang scrollWidth mitten im Aufbau einer Partitur eine
	// Stilberechnung der ganzen Seite (in Files bei 4x CPU-Drosselung
	// gemessen: ~390 ms), und waehrend des Ladens rendert die Leiste oft neu.
	updated() {
		this.scheduleOverflow()
	},

	beforeUnmount() {
		cancelAnimationFrame(this.overflowFrame)
		this.setTransportEl(null)
		this.setBarEl(null)
	},

	methods: {
		t(text, vars) {
			return translate('scoreview', text, vars)
		},

		/**
		 * Den Transport beobachten, solange er steht - als Funktions-Ref,
		 * weil er mit dem Einfahren im Vollbild verschwindet und wiederkommt.
		 *
		 * @param {?Element} el
		 */
		setTransportEl(el) {
			if (el === this.transportEl) {
				return
			}
			this.overflowObserver?.disconnect()
			this.overflowObserver = null
			this.transportEl = el
			if (!el || typeof ResizeObserver === 'undefined') {
				return
			}
			this.overflowObserver = new ResizeObserver(() => this.reportOverflow())
			this.overflowObserver.observe(el)
		},

		/**
		 * Die Leiste selbst beobachten, solange sie steht: Ihre Hoehe sagt
		 * useBarLayout, ob der Platz knapp ist. Waehrend sie eingefahren ist,
		 * meldet sie nichts - die gemerkte Hoehe gilt weiter.
		 *
		 * @param {?Element} el
		 */
		setBarEl(el) {
			if (el === this.barEl) {
				return
			}
			this.heightObserver?.disconnect()
			this.heightObserver = null
			this.barEl = el
			if (!el || typeof ResizeObserver === 'undefined') {
				return
			}
			this.heightObserver = new ResizeObserver(([entry]) => {
				// Opened tools wrap below the transport; that height is
				// fetched on demand and says nothing about the resting bar.
				if (this.compact && this.toolsOpen) {
					return
				}
				this.$emit('height', entry.borderBoxSize?.[0]?.blockSize ?? el.offsetHeight)
			})
			this.heightObserver.observe(el)
		},

		/**
		 * Ueberlauf statt Umbruch: Der Transport ist ein Container
		 * (`container-type: inline-size`, fuer die Abfragen im Viewer), und
		 * ein solcher hat fuer Flexbox keine Eigenbreite - er wird beliebig
		 * zusammengedrueckt, statt die Leiste umbrechen zu lassen, und sein
		 * Inhalt ragt dann unter die Werkzeuge. Genau das zeigt scrollWidth.
		 * Der Suchlauf gibt vorher bis auf seine Mindestbreite nach,
		 * ueberlaufen heisst also wirklich: kein Platz mehr.
		 */
		scheduleOverflow() {
			if (this.overflowFrame) {
				return
			}
			this.overflowFrame = requestAnimationFrame(() => {
				this.overflowFrame = 0
				this.reportOverflow()
			})
		},

		reportOverflow() {
			const el = this.transportEl
			if (!el) {
				return
			}
			this.$emit('overflow', !this.compact && el.scrollWidth > el.clientWidth + 1)
		},
	},
}
</script>

<style scoped>
/*
 * Zwei Streifen: Transport (immer) und Werkzeuge (auf schmalen Schirmen nur
 * auf Abruf). Auf breiten Schirmen stehen beide nebeneinander und ergeben
 * dieselbe eine Zeile wie zuvor.
 */
.scoreview-bar {
	flex: 0 0 auto;
	display: flex;
	align-items: center;
	gap: 6px;
	padding: 4px 8px;
	border-bottom: 1px solid var(--color-border);
	background: var(--color-main-background);
}

.scoreview-bar-transport,
.scoreview-bar-tools {
	display: flex;
	align-items: center;
	gap: 6px;
}

/* Der Transport bekommt den Platz, den der Suchlauf braucht; die Werkzeuge
   sind so breit, wie sie sind. */
.scoreview-bar-transport {
	flex: 1 1 auto;
	min-width: 0;
}

.scoreview-bar-tools {
	flex: 0 0 auto;
}

/*
 * Schmal: die Werkzeuge unter den Transport, und nur, wenn sie geholt wurden.
 * Sie duerfen dann umbrechen - im aufgeklappten Zustand ist Hoehe kein
 * Problem, dauerhaft war sie es.
 */
.scoreview-bar--compact {
	flex-direction: column;
	align-items: stretch;
}

.scoreview-bar--compact .scoreview-bar-tools {
	flex-wrap: wrap;
	justify-content: flex-start;
	padding-block-start: 4px;
	border-block-start: 1px solid var(--color-border);
}

/* Der Punkt am „Mehr"-Knopf: ein aktives Werkzeug muss sichtbar bleiben,
   auch wenn sein Schalter im Menue steckt. */
.scoreview-more-icon {
	position: relative;
	display: inline-flex;
}

.scoreview-more-dot {
	position: absolute;
	inset-block-start: -2px;
	inset-inline-end: -2px;
	inline-size: 8px;
	block-size: 8px;
	border-radius: 50%;
	background: var(--color-primary-element);
}

/*
 * Die eingefahrene Leiste im Vollbild. Bewusst als Knopf und nicht als reine
 * Linie: Sie ist anzutippen, und Vorlesewerkzeuge sollen das auch so
 * ankuendigen.
 */
.scoreview-bar-line {
	flex: 0 0 auto;
	display: block;
	inline-size: 100%;
	block-size: 8px;
	padding: 0;
	border: none;
	border-radius: 0;
	background: var(--color-background-dark);
	cursor: pointer;
}

/*
 * Nextcloud's global button style gives every <button> a 44 px minimum height
 * and a 3 px margin - measured in Files, the "8 px" line was 44 px tall and
 * left the score 9 px of the bar's height. The margin comes from
 * `button:not(.button-vue, …):not(…)`, specificity (0,2,1), which beats one
 * scoped class; hence the doubled class.
 */
.scoreview-bar-line.scoreview-bar-line {
	min-block-size: 0;
	margin: 0;
}

.scoreview-bar-line-fill {
	display: block;
	inline-size: 100%;
	block-size: 100%;
}

.scoreview-bar-line-fill rect {
	fill: var(--color-primary-element);
}

/* Das SVG zeichnet von links; in RTL waechst die Linie von rechts. */
.scoreview-bar-line-fill:dir(rtl) {
	transform: scaleX(-1);
}

/*
 * Die Breite des Transportstreifens ist der Bezug fuer die Container-Abfrage
 * im Viewer (Suchlauf und Taktsumme weichen auf den schmalsten Telefonen) -
 * an der Breite des Streifens statt an der des Fensters, weil der Viewer
 * auch in einem schmalen Rahmen stecken kann.
 */
.scoreview-bar-transport {
	container-type: inline-size;
}

.scoreview-bar--compact .scoreview-bar-transport {
	gap: 4px;
}
</style>
