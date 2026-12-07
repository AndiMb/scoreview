import axios from '@nextcloud/axios'
import { parseSvgSizeMm, parseViewBox } from '../lib/scoreLayout.js'
import { sanitizeSvgPage } from '../lib/svgSanitizer.js'
import { cachedSvgPage, cacheSvgPage, svgPageCacheGeneration } from './svgPageCache.js'

// Pages on their way: key -> Promise of the sanitized page. A page asked for
// twice - early by the session, which knows the address before any
// ScorePage is mounted, and then by the page itself; or ahead for the next
// piece of a set list and then for real - is fetched and sanitized once.
const pending = new Map()

/**
 * @param {string} url
 * @param {number} index
 * @return {string} the key of svgPageCache.js
 */
export function svgPageKey(url, index) {
	return `${url}|${index}`
}

/**
 * A page sanitized and ready to go in (lib/svgSanitizer.js) - from the cache
 * (svgPageCache.js), from a fetch already running, or fetched now.
 *
 * The prefix of the glyph ids depends on the page's index (see
 * namespaceIds() in the sanitizer), which is why the index is part of the
 * key: the same address under another index is another page.
 *
 * @param {string} url
 * @param {number} index
 * @return {Promise<{markup: string, source: object, viewBox: object, sizeMm: ?object}>}
 */
export function loadSvgPage(url, index) {
	const key = svgPageKey(url, index)
	const cached = cachedSvgPage(key)
	if (cached) {
		return Promise.resolve(cached)
	}
	if (pending.has(key)) {
		return pending.get(key)
	}
	const generation = svgPageCacheGeneration()
	const promise = axios.get(url, { responseType: 'text' }).then((res) => {
		// Der Praefix macht die Glyph-Kennungen dieser Seite im
		// Dokument eindeutig - ohne ihn greift die zweite Seite auf
		// die Glyphen der ersten zu, solange beide geladen sind
		// (siehe namespaceIds()).
		const { markup, source } = sanitizeSvgPage(res.data, `p${index}-`)
		const page = {
			viewBox: parseViewBox(res.data),
			sizeMm: parseSvgSizeMm(res.data),
			markup,
			source,
		}
		cacheSvgPage(key, page, generation)
		return page
	}).finally(() => {
		pending.delete(key)
	})
	pending.set(key, promise)
	return promise
}

/**
 * The same, for a page nobody shows yet: errors stay here, the page that
 * is shown later asks again and reports its own.
 *
 * @param {string} url
 * @param {number} index
 */
export function prepareSvgPage(url, index) {
	loadSvgPage(url, index).catch(() => {})
}
