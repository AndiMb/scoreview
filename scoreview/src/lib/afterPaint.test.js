import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { afterPaint } from './afterPaint.js'

describe('afterPaint', () => {
	let frames
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		frames = new Map()
		let next = 1
		vi.stubGlobal('requestAnimationFrame', (cb) => {
			frames.set(next, cb)
			return next++
		})
		vi.stubGlobal('cancelAnimationFrame', (handle) => frames.delete(handle))
	})
	afterEach(() => {
		vi.useRealTimers()
		vi.unstubAllGlobals()
	})
	const runFrame = () => {
		const due = [...frames.values()]
		frames.clear()
		due.forEach((cb) => cb())
	}

	it('runs only after the frame and the task behind it', () => {
		const fn = vi.fn()
		afterPaint(fn)
		vi.runAllTimers()
		expect(fn).not.toHaveBeenCalled()
		runFrame()
		expect(fn).not.toHaveBeenCalled()
		vi.runAllTimers()
		expect(fn).toHaveBeenCalledTimes(1)
	})

	it('can be cancelled before the frame and after it', () => {
		const early = vi.fn()
		afterPaint(early)()
		runFrame()
		vi.runAllTimers()
		expect(early).not.toHaveBeenCalled()

		const late = vi.fn()
		const cancel = afterPaint(late)
		runFrame()
		cancel()
		vi.runAllTimers()
		expect(late).not.toHaveBeenCalled()
	})
})
