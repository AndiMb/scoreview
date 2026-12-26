// The sync points of recordings already compared, on this device: comparing
// costs a phone many seconds, and the answer only changes with the recording
// or the score. Not on the server - it can be computed again at any time, so
// there is nothing to share, to migrate or to clean up.

import { readStored, writeStored } from './storage.js'

const STORAGE_KEY = 'scoreview.audioSync'
/** About 5 kB each. */
const MAX_ENTRIES = 12
/** Raised when lib/audioAlign.js finds better points than before. */
const VERSION = 1

/**
 * @param {{id: number, etag: string}} file the recording
 * @param {string} scoreEtag
 * @return {string}
 */
export function syncKey(file, scoreEtag) {
	return [VERSION, file.id, file.etag, scoreEtag].join(':')
}

/**
 * @return {Array<{key: string, value: object}>}
 */
function readAll() {
	try {
		const list = JSON.parse(readStored(STORAGE_KEY) ?? '[]')
		return Array.isArray(list) ? list.filter((e) => typeof e?.key === 'string' && Array.isArray(e.value?.runs)) : []
	} catch {
		return []
	}
}

/**
 * @param {string} key
 * @return {?import('./audioAlign.js').Alignment}
 */
export function readSync(key) {
	const found = readAll().find((e) => e.key === key)
	return found
		? { ...found.value, runs: found.value.runs.map((run) => run.map(([audioMs, scoreMs]) => ({ audioMs, scoreMs }))) }
		: null
}

/**
 * @param {string} key
 * @param {import('./audioAlign.js').Alignment} alignment
 */
export function writeSync(key, alignment) {
	const value = { ...alignment, runs: alignment.runs.map((run) => run.map((p) => [Math.round(p.audioMs), Math.round(p.scoreMs)])) }
	const others = readAll().filter((e) => e.key !== key)
	writeStored(STORAGE_KEY, JSON.stringify([{ key, value }, ...others].slice(0, MAX_ENTRIES)))
}
