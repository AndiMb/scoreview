import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readSync, syncKey, writeSync } from './audioSyncCache.js'

const alignment = (scoreMs) => ({ runs: [[{ audioMs: 0.4, scoreMs }, { audioMs: 500, scoreMs: scoreMs + 500 }]], semitones: 0, similarity: 0.9, coverage: 1 })

describe('audioSyncCache', () => {
	beforeEach(() => {
		const store = new Map()
		vi.stubGlobal('localStorage', {
			getItem: (k) => store.get(k) ?? null,
			setItem: (k, v) => store.set(k, v),
		})
	})
	afterEach(() => vi.unstubAllGlobals())

	it('finds the points again until the recording or the score changes', () => {
		const file = { id: 7, etag: 'a' }
		writeSync(syncKey(file, 's1'), alignment(100))
		expect(readSync(syncKey(file, 's1'))).toEqual({ ...alignment(100), runs: [[{ audioMs: 0, scoreMs: 100 }, { audioMs: 500, scoreMs: 600 }]] })
		expect(readSync(syncKey(file, 's2'))).toBeNull()
		expect(readSync(syncKey({ id: 7, etag: 'b' }, 's1'))).toBeNull()
	})

	it('keeps the latest twelve', () => {
		for (let i = 0; i < 13; i++) {
			writeSync('k' + i, alignment(i))
		}
		expect(readSync('k0')).toBeNull()
		expect(readSync('k12')).not.toBeNull()
	})

	it('survives what is not its own', () => {
		localStorage.setItem('scoreview.audioSync', '{"x":1}')
		expect(readSync('k')).toBeNull()
	})
})
