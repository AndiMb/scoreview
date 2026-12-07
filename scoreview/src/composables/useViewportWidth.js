import { readonly, ref } from 'vue'

/**
 * The page's width, as one reactive value for the whole page - for
 * decisions such as "narrow screen", not for layout to the pixel.
 *
 * Why not `window.innerWidth` where it is needed: read while the document
 * has unapplied changes - a score being mounted - it forces the browser to
 * recalculate the styles of the whole document first. Measured in Files at
 * 4x CPU throttling: ~370-400 ms per read, because Nextcloud's Files page
 * carries some 600 stylesheets. A ResizeObserver is told the width after the
 * browser's own layout, at no extra cost. Until its first notice the value
 * is 0, which the readers take as "not known yet".
 *
 * `document.documentElement` is observed, so the value excludes a classic
 * scrollbar where `innerWidth` includes it - irrelevant for the thresholds
 * it serves (600 px and the like).
 */
const width = ref(0)
let observer = null

/** @return {import('vue').Ref<number>} */
export function useViewportWidth() {
	if (observer === null && typeof ResizeObserver !== 'undefined' && typeof document !== 'undefined') {
		observer = new ResizeObserver((entries) => {
			const box = entries[entries.length - 1]?.contentRect
			if (box) {
				width.value = Math.round(box.width)
			}
		})
		observer.observe(document.documentElement)
	}
	return readonly(width)
}
