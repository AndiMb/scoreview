import { beforeEach, describe, expect, it, vi } from 'vitest'

const axiosGet = vi.fn()
vi.mock('@nextcloud/axios', () => ({ default: { get: axiosGet } }))
// The sanitizer has its own tests (lib/svgSanitizer.test.js); here only
// that it runs once per page and with the page's own prefix.
const sanitizeSvgPage = vi.fn((text, prefix) => ({ markup: `${prefix}${text}`, source: {} }))
vi.mock('../lib/svgSanitizer.js', () => ({ sanitizeSvgPage }))
vi.mock('../lib/scoreLayout.js', () => ({ parseViewBox: () => ({ width: 1 }), parseSvgSizeMm: () => null }))

const { clearSvgPageCache, cachedSvgPage } = await import('./svgPageCache.js')
const { loadSvgPage, prepareSvgPage, svgPageKey } = await import('./svgPageLoad.js')

describe('loadSvgPage', () => {
	beforeEach(() => {
		clearSvgPageCache()
		axiosGet.mockReset()
		sanitizeSvgPage.mockClear()
	})

	it('fetches and sanitizes a page asked for twice only once', async () => {
		let answer
		axiosGet.mockReturnValue(new Promise((resolve) => {
			answer = resolve
		}))
		prepareSvgPage('/p1', 0)
		const shown = loadSvgPage('/p1', 0)
		answer({ data: '<svg/>' })
		const page = await shown
		expect(axiosGet).toHaveBeenCalledTimes(1)
		expect(sanitizeSvgPage).toHaveBeenCalledTimes(1)
		expect(page.markup).toBe('p0-<svg/>')
		expect(cachedSvgPage(svgPageKey('/p1', 0))).toBe(page)
		// From the cache now.
		expect(await loadSvgPage('/p1', 0)).toBe(page)
		expect(axiosGet).toHaveBeenCalledTimes(1)
	})

	it('keeps the index in the key - another index is another page', async () => {
		axiosGet.mockResolvedValue({ data: '<svg/>' })
		const a = await loadSvgPage('/p', 0)
		const b = await loadSvgPage('/p', 1)
		expect(a.markup).toBe('p0-<svg/>')
		expect(b.markup).toBe('p1-<svg/>')
	})

	it('forgets a failed fetch, and a prepared one raises nothing', async () => {
		axiosGet.mockRejectedValueOnce(new Error('404'))
		prepareSvgPage('/p', 0)
		await Promise.resolve()
		await Promise.resolve()
		axiosGet.mockResolvedValue({ data: '<svg/>' })
		expect((await loadSvgPage('/p', 0)).markup).toBe('p0-<svg/>')
		expect(axiosGet).toHaveBeenCalledTimes(2)
	})

	it('does not put a page back into a cache cleared meanwhile', async () => {
		let answer
		axiosGet.mockReturnValue(new Promise((resolve) => {
			answer = resolve
		}))
		const shown = loadSvgPage('/p', 0)
		clearSvgPageCache()
		answer({ data: '<svg/>' })
		await shown
		expect(cachedSvgPage(svgPageKey('/p', 0))).toBeUndefined()
	})
})
