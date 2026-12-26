import { computed, shallowRef, watch } from 'vue'
import { offerAfterTurn, resolveStep, stoppedAtEnd } from '../lib/pieceTurn.js'
import { nextIndex, previousIndex } from '../lib/setlistNav.js'

/**
 * From the last line of a piece to the next one with the gesture that turns
 * pages (lib/pieceTurn.js): the first step at the edge offers the piece, the
 * next one takes it. Playback that reaches the end offers it as well - then
 * the hands were free for the singing, and nobody has turned to the last
 * line yet.
 *
 * The offer is what is on screen: it stands until it is taken, dismissed or
 * no longer true, and while it stands a step takes it, wherever the page is.
 *
 * @param {object} deps
 * @param {() => {entries: object[], index: ?number, position: object}} deps.setlist
 * @param {() => boolean} deps.permitted the policy for `nextPiece`
 * @param {() => boolean} deps.isPlaying reactive
 * @param {() => number} deps.positionMs where playback stands, score ms
 * @param {() => number} deps.durationMs
 * @param {() => void} deps.next
 * @param {() => void} deps.previous
 * @param {() => number} [deps.now]
 * @return {object}
 */
export function usePieceTurn({ setlist, permitted, isPlaying, positionMs, durationMs, next, previous, now = () => performance.now() }) {
	/** @type {import('vue').ShallowRef<?{dir: 1|-1, atMs: number}>} */
	const offer = shallowRef(null)

	/** Label of the offered piece, null while nothing is offered. */
	const label = computed(() => {
		if (offer.value === null) {
			return null
		}
		const { entries, index } = setlist()
		const i = (offer.value.dir > 0 ? nextIndex : previousIndex)(entries, index ?? -1)
		return i === null ? null : entries[i].label
	})
	const direction = computed(() => (label.value === null ? 0 : offer.value.dir))

	function clear() {
		offer.value = null
	}

	/** To the offered piece. */
	function take() {
		const dir = direction.value
		clear()
		if (dir !== 0) {
			(dir > 0 ? next : previous)()
		}
	}

	/**
	 * One step of the pedal or a page key.
	 *
	 * @param {1|-1} dir
	 * @param {() => boolean} turn pages; answers whether the view moved
	 */
	function step(dir, turn) {
		if (!permitted()) {
			clear()
			turn()
			return
		}
		const what = resolveStep(direction.value === 0 ? null : offer.value, dir, now())
		if (what === 'switch') {
			take()
		} else if (what === 'turn') {
			offer.value = offerAfterTurn({ moved: turn(), dir, position: setlist().position, nowMs: now() })
		}
	}

	watch(isPlaying, (playing) => {
		if (playing) {
			clear()
		} else if (permitted() && stoppedAtEnd(positionMs(), durationMs())) {
			offer.value = offerAfterTurn({ moved: false, dir: 1, position: setlist().position, nowMs: now() })
		}
	})
	// Another piece or another list: what was offered is behind us.
	watch(() => setlist().index, clear)

	return { label, direction, step, take, clear }
}
