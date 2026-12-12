import { describe, expect, it } from 'vitest'
import { createTapLoad } from './tapLoad.js'

function feed(load, fromMs, toMs, everyMs) {
	for (let at = fromMs; at < toMs; at += everyMs) {
		load.tap(at)
	}
}

describe('createTapLoad', () => {
	it('is not busy while the taps come on time', () => {
		const load = createTapLoad({ everyMs: 50 })
		feed(load, 0, 10000, 50)
		expect(load.busy()).toBe(false)
		expect(load.missedShare()).toBeCloseTo(0, 2)
	})

	it('is busy when a quarter of the taps go missing', () => {
		const load = createTapLoad({ everyMs: 50 })
		// 1.5 s every 5 s without a tap.
		for (let at = 0; at < 20000; at += 50) {
			if (at % 5000 >= 1500) {
				load.tap(at)
			}
		}
		expect(load.missedShare()).toBeGreaterThan(0.2)
		expect(load.busy()).toBe(true)
	})

	it('forgets what is older than its window', () => {
		const load = createTapLoad({ everyMs: 50, windowMs: 10000 })
		feed(load, 0, 5000, 500)
		feed(load, 5000, 20000, 50)
		expect(load.busy()).toBe(false)
	})

	it('starts afresh after a reset', () => {
		const load = createTapLoad({ everyMs: 50 })
		feed(load, 0, 5000, 500)
		load.reset()
		load.tap(60000)
		expect(load.missedShare()).toBe(0)
	})
})
