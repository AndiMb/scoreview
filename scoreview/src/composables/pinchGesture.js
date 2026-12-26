import { computePinchZoom } from '../lib/scoreLayout.js'
import { createPinchPreview } from './pinchPreview.js'

/**
 * Two fingers on the pages (useZoom.js) or on the system band
 * (useBandZoom.js). A single finger scrolls as usual; the browser's own pinch
 * zoom is off there by `touch-action`, so the listeners are passive and call
 * no preventDefault().
 *
 * While the fingers move, a scale on the compositor stands in where it can
 * (pinchPreview.js), and the zoom is set once when they let go: one layout
 * for the whole gesture. Elsewhere the zoom follows, at most once per frame -
 * touchmove fires faster than the screen refreshes on many devices, and every
 * change lays everything out anew.
 *
 * @param {object} deps
 * @param {() => number} deps.current the zoom when the fingers go down
 * @param {(zoom: number) => void} deps.commit
 * @param {{min: number, max: number}} deps.limits
 * @return {{onTouchStart: (event: TouchEvent) => void, onTouchMove: (event: TouchEvent) => void, onTouchEnd: (event: TouchEvent) => void, stop: () => void}}
 */
export function createPinchGesture({ current, commit, limits }) {
	const preview = createPinchPreview()
	let pinching = false
	let previewing = false
	let startDistance = 0
	let startZoom = 1
	let zoom = null
	let frame = null

	function distance(touches) {
		return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY)
	}

	function onTouchStart(event) {
		if (event.touches.length !== 2) {
			return
		}
		pinching = true
		startDistance = distance(event.touches)
		startZoom = current()
		zoom = null
		previewing = preview.supported(event.currentTarget)
		if (previewing) {
			preview.start(event.currentTarget, event.touches)
		}
	}

	function onTouchMove(event) {
		if (!pinching || event.touches.length !== 2) {
			return
		}
		zoom = computePinchZoom(startDistance, distance(event.touches), startZoom, limits)
		if (frame === null) {
			frame = requestAnimationFrame(() => {
				frame = null
				if (previewing) {
					preview.show(zoom / startZoom)
				} else {
					commit(zoom)
				}
			})
		}
	}

	function onTouchEnd(event) {
		if (event.touches.length < 2 && pinching) {
			const chosen = previewing ? zoom : null
			stop()
			if (chosen !== null) {
				commit(chosen)
			}
		}
	}

	/** Ends the gesture without setting anything. */
	function stop() {
		if (frame !== null) {
			cancelAnimationFrame(frame)
			frame = null
		}
		preview.end()
		previewing = false
		pinching = false
		zoom = null
	}

	return { onTouchStart, onTouchMove, onTouchEnd, stop }
}
