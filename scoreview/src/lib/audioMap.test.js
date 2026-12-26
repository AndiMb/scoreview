import { describe, expect, it } from 'vitest'
import { createAudioMap } from './audioMap.js'

// 5 s of talk, bars at half speed, then the score skips from 4 s to 10 s.
const runs = [
	[{ audioMs: 5000, scoreMs: 0 }, { audioMs: 7000, scoreMs: 1000 }, { audioMs: 10000, scoreMs: 4000 }],
	[{ audioMs: 10200, scoreMs: 10000 }, { audioMs: 12200, scoreMs: 12000 }],
]
const map = createAudioMap(runs)

describe('createAudioMap', () => {
	it('goes both ways between the points', () => {
		expect(map.toScore(6000)).toBe(500)
		expect(map.toScore(8500)).toBe(2500)
		expect(map.toAudio(500)).toEqual({ audioMs: 6000, missing: false })
		expect(map.toAudio(11000)).toEqual({ audioMs: 11200, missing: false })
	})

	it('lets the score wait where the recording has something else', () => {
		expect(map.toScore(0)).toBe(0)
		expect(map.toScore(10100)).toBe(4000)
		expect(map.toScore(60000)).toBe(12000)
		expect(map.rateAt(1000)).toBe(0)
		expect(map.rateAt(6000)).toBe(0.5)
	})

	it('says when the recording leaves a place out, and where it goes on', () => {
		expect(map.toAudio(6000)).toEqual({ audioMs: 10200, missing: true })
		expect(map.toAudio(20000)).toEqual({ audioMs: 12200, missing: true })
		expect(map.toAudio(12500).missing).toBe(false)
	})
})
