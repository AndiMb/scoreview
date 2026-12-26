import { describe, expect, it, vi } from 'vitest'
import { usePaging } from './usePaging.js'

/**
 * One page of 900 px below 12 px of padding, in a view of 700 px.
 *
 * @param {number} scrollTop
 */
function setup(scrollTop) {
	const el = {
		scrollTop,
		clientHeight: 700,
		scrollHeight: 924,
		getBoundingClientRect: () => ({ top: 0 }),
		scrollTo: vi.fn(({ top }) => {
			el.scrollTop = top
		}),
	}
	const page = {
		viewBox: { minY: 0, height: 900 },
		$el: { getBoundingClientRect: () => ({ top: 12 - el.scrollTop, height: 900 }) },
	}
	const onManualScroll = vi.fn()
	const paging = usePaging({ scrollEl: () => el, pages: () => [page], measureRects: () => [{ y: 100, h: 50 }, { y: 300, h: 50 }], onManualScroll, spread: () => true })
	return { el, paging, onManualScroll }
}

describe('usePaging.page', () => {
	it('says that it moved', () => {
		const { el, paging } = setup(0)
		expect(paging.page(1)).toBe(true)
		expect(el.scrollTop).toBeGreaterThan(0)
	})

	it('has nowhere to go back to at the start - a step back never moves forward', () => {
		const { el, paging, onManualScroll } = setup(0)
		expect(paging.page(-1)).toBe(false)
		expect(el.scrollTop).toBe(0)
		expect(onManualScroll).not.toHaveBeenCalled()
	})

	it('has nowhere to go at the end', () => {
		expect(setup(224).paging.page(1)).toBe(false)
	})
})
