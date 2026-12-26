import axios from '@nextcloud/axios'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { usePracticeExport } from './usePracticeExport.js'

vi.hoisted(() => {
	globalThis.SCOREVIEW_APP_VERSION = '0'
})
vi.mock('@nextcloud/axios', () => ({ default: { post: vi.fn() } }))
vi.mock('@nextcloud/router', () => ({
	generateFilePath: () => '/worker.js',
	generateUrl: (url, params) => url.replace('{fileId}', params?.fileId),
}))
vi.mock('../l10n.js', () => ({ t: (text) => text }))

let rendered = 0

beforeEach(() => {
	rendered = 0
	vi.stubGlobal('Worker', class {
		postMessage() {
			rendered++
			queueMicrotask(() => this.onmessage({ data: { type: 'done', mp3: new ArrayBuffer(8) } }))
		}

		terminate() {}
	})
})

describe('usePracticeExport', () => {
	it('saves the rendered track after a conflict, next to the score it came from', async () => {
		let fileId = 7
		const practice = usePracticeExport({
			fileId: () => fileId,
			score: () => ({ title: 'Song', composer: '' }),
			midi: () => new ArrayBuffer(4),
			soundFont: async () => new ArrayBuffer(4),
			base: () => ({ rate: 1, transpose: 0, durationMs: 1000 }),
			mix: () => ({ volumes: new Map([[0, 100]]), pans: new Map(), programs: new Map() }),
			myPartName: () => 'Alto',
			coach: () => false,
		})
		axios.post.mockRejectedValueOnce({ response: { status: 409, data: { reason: 'exists', suggested: 'Song (2).mp3' } } })
		await practice.exportOne({ metronome: false, range: null, target: 'folder', ownFolder: null })
		expect(practice.error.value).toBe('')
		expect(practice.conflict.value?.suggested).toBe('Song (2).mp3')

		// A leader switches the piece while the question stands.
		fileId = 8
		axios.post.mockResolvedValueOnce({ data: { name: 'Song (2).mp3' } })
		await practice.resolveConflict('rename')
		expect(rendered).toBe(1)
		expect(axios.post.mock.calls[1][0]).toContain('/scores/7/')
		expect(axios.post.mock.calls[1][0]).toContain('name=Song+%282%29.mp3')
		expect(practice.saved.value).toEqual([{ name: 'Song (2).mp3' }])
	})
})
