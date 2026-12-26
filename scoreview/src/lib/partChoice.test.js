import { describe, expect, it } from 'vitest'
import { targetPartsOf, toggleId } from './partChoice.js'

describe('partChoice', () => {
	it('adds and removes an id, number or string alike', () => {
		expect(toggleId(['1'], 2)).toEqual(['1', '2'])
		expect(toggleId(['1', '2'], '1')).toEqual(['2'])
		expect(toggleId(['1', '2'], 2)).toEqual(['1'])
	})

	it('gives the chosen parts in score order, with string ids and nothing else', () => {
		const parts = [{ id: 1, name: 'Soprano', staves: 1 }, { id: 2, name: 'Alto' }, { id: 3, name: 'Bass' }]
		expect(targetPartsOf(parts, ['3', '1', '9'])).toEqual([{ id: '1', name: 'Soprano' }, { id: '3', name: 'Bass' }])
	})
})
