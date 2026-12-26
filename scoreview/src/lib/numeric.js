// Small numeric helpers - one copy instead of one per file. Pure.

/**
 * @param {number} v
 * @param {number} min
 * @param {number} max
 * @return {number} v limited to [min, max]
 */
export function clamp(v, min, max) {
	return Math.min(max, Math.max(min, v))
}

/**
 * Binary search in an ascending array.
 *
 * @param {ArrayLike} sorted ascending (by `key`, if given)
 * @param {number} value
 * @param {?function(object): number} [key] what the entries are sorted by
 * @return {number} the first index whose entry is >= value (sorted.length if none)
 */
export function lowerBound(sorted, value, key = null) {
	let lo = 0
	let hi = sorted.length
	while (lo < hi) {
		const mid = (lo + hi) >> 1
		if ((key ? key(sorted[mid]) : sorted[mid]) < value) {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	return lo
}

/**
 * Like lowerBound(), but the first index whose entry is > value.
 *
 * @param {ArrayLike} sorted ascending (by `key`, if given)
 * @param {number} value
 * @param {?function(object): number} [key]
 * @return {number}
 */
export function upperBound(sorted, value, key = null) {
	let lo = 0
	let hi = sorted.length
	while (lo < hi) {
		const mid = (lo + hi) >> 1
		if ((key ? key(sorted[mid]) : sorted[mid]) <= value) {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	return lo
}

/**
 * @param {number[]} values in any order, at least one
 * @return {number}
 */
export function median(values) {
	const sorted = [...values].sort((a, b) => a - b)
	const mid = Math.floor(sorted.length / 2)
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
