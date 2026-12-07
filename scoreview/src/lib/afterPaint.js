/**
 * Runs `fn` once the browser has drawn the next frame - when the layout of
 * everything that went in before is done and reading it costs nothing
 * extra.
 *
 * For measurements that need not hold up the first picture: read in the
 * middle of mounting a score, a layout query (getBBox, getBoundingClientRect,
 * clientWidth) forces the browser to recalculate the styles of the whole
 * page first, and in Nextcloud's Files with its ~600 stylesheets that was
 * measured at ~400 ms each at 4x CPU throttling. After the paint the same
 * query reads what the frame has already computed.
 *
 * requestAnimationFrame alone is too early (it runs before that frame's
 * layout); the task queued from it runs after the paint.
 *
 * @param {() => void} fn
 * @return {() => void} cancels it, if it has not run yet
 */
export function afterPaint(fn) {
	let timer = null
	let frame = requestAnimationFrame(() => {
		frame = null
		timer = setTimeout(() => {
			timer = null
			fn()
		}, 0)
	})
	return () => {
		if (frame !== null) {
			cancelAnimationFrame(frame)
			frame = null
		}
		if (timer !== null) {
			clearTimeout(timer)
			timer = null
		}
	}
}
