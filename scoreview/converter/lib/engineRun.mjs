/**
 * The engine calls of a conversion, from a loaded score to the artifacts -
 * one copy for the two places that make them: convert.mjs (server, sidecar)
 * and src/lib/clientConversion.js (browser, E7). The order of the calls is
 * part of the result, so two copies could drift into two different sets of
 * artifacts (E3). Pure apart from the score it is handed: no engine import,
 * no file system - webpack bundles this file for the viewer.
 */

import { toPositions, toVariantMeta } from './artifacts.mjs'
import { ConversionError } from './errors.mjs'
import { engineViewOptions } from './variantKey.mjs'

/**
 * @param {object} score
 * @param {(page: number, of: number) => void} onPage before each page, 1-based
 * @return {Promise<string[]>}
 */
async function renderPages(score, onPage) {
	const pageCount = await score.npages()
	if (pageCount < 1) {
		throw new ConversionError('no_pages', 'The engine returned no SVG page.')
	}
	const pages = []
	for (let i = 0; i < pageCount; i++) {
		onPage(i + 1, pageCount)
		// Without the background parameter - the engine paints an opaque
		// white path over the whole viewBox all the same, like MuseScore in
		// the sidecar (M9), only without a class attribute. It cannot be
		// switched off; the cursor lies BEHIND the SVG, so the viewer sets
		// both spellings of that path to fill:none (ScorePage.vue).
		pages.push(await score.saveSvg(i))
	}
	return pages
}

/**
 * @param {object} score a loaded score
 * @param {(page: number, of: number) => void} [onPage]
 * @return {Promise<{pages: string[], midi: Uint8Array, timing: object, measures: object, meta: object}>}
 */
export async function renderBase(score, onPage = () => {}) {
	return {
		pages: await renderPages(score, onPage),
		midi: await score.saveMidi(),
		timing: toPositions(JSON.parse(await score.savePositions(true))),
		measures: toPositions(JSON.parse(await score.savePositions(false))),
		meta: await score.metadata(),
	}
}

/**
 * One display variant of a score (E19). applyView() edits the loaded score
 * and nothing takes the edit back, so every variant needs a fresh load.
 *
 * @param {object} score a freshly loaded score
 * @param {string} key canonical variant key
 * @param {object} variant parseVariantKey(key)
 * @param {(page: number, of: number) => void} [onPage]
 * @return {Promise<{pages: string[], timing: object, measures: object, meta: object}>}
 */
export async function renderVariant(score, key, variant, onPage = () => {}) {
	if (variant.source.kind === 'ex') {
		const stored = (await score.metadata()).excerpts ?? []
		if (variant.source.index >= stored.length) {
			throw new Error(`The score has no stored part ${variant.source.index} (it has ${stored.length}).`)
		}
		await score.setExcerptId(variant.source.index)
	} else if (variant.source.kind === 'part') {
		const [id] = await score.generateExcerpts([variant.source.partId])
		await score.setExcerptId(id)
	}
	await score.applyView(engineViewOptions(variant))

	return {
		pages: await renderPages(score, onPage),
		timing: toPositions(JSON.parse(await score.savePositions(true))),
		// Measures numbered as the full score numbers them (I2): a part's
		// multimeasure rest stands for every measure it covers.
		measures: toPositions(JSON.parse(await score.savePositions(false, true))),
		meta: toVariantMeta(await score.metadata(), await score.viewMapping(), key),
	}
}
