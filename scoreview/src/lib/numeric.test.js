import { describe, expect, it } from 'vitest'
import { clamp, lowerBound, median, upperBound } from './numeric.js'

describe('clamp', () => {
	it('limits to the range and keeps values inside', () => {
		expect(clamp(-1, 0, 10)).toBe(0)
		expect(clamp(11, 0, 10)).toBe(10)
		expect(clamp(4.5, 0, 10)).toBe(4.5)
	})
})

describe('lowerBound', () => {
	it('finds the first entry not below the value', () => {
		const sorted = Float64Array.from([1, 3, 3, 7])
		expect(lowerBound(sorted, 0)).toBe(0)
		expect(lowerBound(sorted, 3)).toBe(1)
		expect(lowerBound(sorted, 4)).toBe(3)
		expect(lowerBound(sorted, 8)).toBe(4)
		expect(lowerBound([], 1)).toBe(0)
	})
})

describe('upperBound', () => {
	it('is the first index past the value, and lowerBound the first at it', () => {
		const list = [1, 3, 3, 5]
		expect([lowerBound(list, 3), upperBound(list, 3)]).toEqual([1, 3])
		expect([upperBound(list, 0), upperBound(list, 5), upperBound([], 1)]).toEqual([0, 4, 0])
	})

	it('searches by a key', () => {
		const list = [{ at: 1 }, { at: 3 }, { at: 3 }]
		expect([lowerBound(list, 3, (e) => e.at), upperBound(list, 1, (e) => e.at)]).toEqual([1, 1])
	})
})

describe('median', () => {
	it('takes the middle, or the mean of the two in the middle, and leaves the list alone', () => {
		const list = [5, 1, 3]
		expect(median(list)).toBe(3)
		expect(list).toEqual([5, 1, 3])
		expect(median([4, 1, 2, 3])).toBe(2.5)
	})
})
