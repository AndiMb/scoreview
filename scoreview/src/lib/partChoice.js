// The parts something is addressed to - a note, a saved loop, a shared
// recording - as the choice list keeps them (ids as strings) and as the API
// takes them (id and name, see lib/Service/TargetParts.php). Pure.

/**
 * @param {string[]} ids
 * @param {number|string} id
 * @return {string[]} the list with `id` added, or without it if it was in
 */
export function toggleId(ids, id) {
	const key = String(id)
	return ids.includes(key) ? ids.filter((x) => x !== key) : [...ids, key]
}

/**
 * @param {Array<{id: number|string, name: string}>} parts of the score
 * @param {string[]} ids the chosen ones
 * @return {Array<{id: string, name: string}>} in score order
 */
export function targetPartsOf(parts, ids) {
	return parts
		.filter((part) => ids.includes(String(part.id)))
		.map((part) => ({ id: String(part.id), name: part.name }))
}
