// translate() for the whole frontend: @nextcloud/l10n with the cache from
// lib/translateCache.js in front. Components import it from here instead of
// from @nextcloud/l10n - see that file for why.
import { translate as nextcloudTranslate } from '@nextcloud/l10n'
import { createCachedTranslate } from './lib/translateCache.js'

export const translate = createCachedTranslate(nextcloudTranslate)

/**
 * The one call the whole frontend translates with. tools/l10n.mjs collects
 * the texts by its name and a literal first argument.
 *
 * @param {string} text English source text
 * @param {object} [vars] values for its {placeholders}
 * @return {string}
 */
export const t = (text, vars) => translate('scoreview', text, vars)
