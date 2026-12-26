import { describe, expect, it } from 'vitest'
import { shownBetweenReports } from './followerTime.js'

describe('shownBetweenReports', () => {
	it('waits at a place moved ahead to the next system', () => {
		expect(shownBetweenReports({ atMs: 0, shownMs: 10000, tempoRatio: 1, phase: 'following', snapped: true }, 200)).toBe(10000)
	})

	const report = { atMs: 1000, shownMs: 5000, tempoRatio: 1.2, phase: 'following' }

	it('is NaN while nothing is known, so the display keeps its own clock', () => {
		expect(shownBetweenReports(null, 1000)).toBeNaN()
		expect(shownBetweenReports({ ...report, shownMs: null }, 1000)).toBeNaN()
	})

	it('runs on at the tempo while following', () => {
		expect(shownBetweenReports(report, 1100)).toBeCloseTo(5120)
	})

	it('stops after maxAheadMs when no report comes', () => {
		expect(shownBetweenReports(report, 5000, 250)).toBeCloseTo(5300)
	})

	it('runs on while the follower runs on without a match', () => {
		expect(shownBetweenReports({ ...report, phase: 'coasting' }, 1100)).toBeCloseTo(5120)
	})

	it('stands while not following', () => {
		expect(shownBetweenReports({ ...report, phase: 'lost' }, 1200)).toBe(5000)
	})
})
