/** Distinct tags one cache entry, or one fill shared by concurrent callers, can carry. */
const CACHE_ENTRY_MAX_TAGS = 32;

/** Longest tag in UTF-8 bytes, counted after any scope prefix has been added. */
const CACHE_TAG_MAX_BYTES = 1024;

/**
 * The distinct tags of one write. Every driver refuses the same tags, so an application
 * that runs on the array driver in development fails the way it would on Redis.
 */
function entryTags(tags: Iterable<string>): string[] {
	const distinct = Array.from(new Set(tags));

	if (
		distinct.length > CACHE_ENTRY_MAX_TAGS ||
		distinct.some((tag) => typeof tag !== 'string' || Buffer.byteLength(tag) > CACHE_TAG_MAX_BYTES)
	) {
		throw new RangeError(
			`Cache entries support at most ${CACHE_ENTRY_MAX_TAGS} tags of ${CACHE_TAG_MAX_BYTES} bytes each.`,
		);
	}

	return distinct;
}

/** Invalidations have no entry cardinality limit, including expanded tenant aliases. */
function invalidationTags(tags: Iterable<string>): string[] {
	const distinct = Array.from(new Set(tags));

	if (
		distinct.some((tag) => typeof tag !== 'string' || Buffer.byteLength(tag) > CACHE_TAG_MAX_BYTES)
	) {
		throw new RangeError(`Cache tags support at most ${CACHE_TAG_MAX_BYTES} bytes each.`);
	}

	return distinct;
}

/** A stored value serves a tagged read only when it carries every tag the reader asked for. */
function carriesTags(stored: ReadonlySet<string>, requested: readonly string[]): boolean {
	return requested.every((tag) => stored.has(tag));
}

export { CACHE_ENTRY_MAX_TAGS, CACHE_TAG_MAX_BYTES, carriesTags, entryTags, invalidationTags };
