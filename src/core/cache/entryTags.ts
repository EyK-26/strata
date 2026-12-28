/** Distinct tags one cache entry, or one fill shared by concurrent callers, can carry. */
const CACHE_ENTRY_MAX_TAGS = 32;

/** Longest tag in UTF-8 bytes, counted after any scope prefix has been added. */
const CACHE_TAG_MAX_BYTES = 1024;

/** Longest key in UTF-8 bytes, counted after any scope prefix has been added. */
const CACHE_KEY_MAX_BYTES = 4096;

/**
 * Bytes of each key and tag limit that a workspace-scoped cache keeps for the scope it prepends
 * (`global:`, `workspace:<id>:`, `scope:*:` and their `tag:` forms are all shorter), so a key or
 * tag has the same limit in every scope.
 */
const CACHE_SCOPE_RESERVED_BYTES = 32;

const NOT_WELL_FORMED = 'Cache keys and tags must be well-formed Unicode (no lone surrogates).';

/** Redis scripts cannot encode a lone UTF-16 surrogate; every driver refuses it alike. */
function notWellFormed(text: string): RangeError | undefined {
	return text.isWellFormed() ? undefined : new RangeError(NOT_WELL_FORMED);
}

function assertWellFormed(text: string): void {
	const error = notWellFormed(text);

	if (error) {
		throw error;
	}
}

/**
 * The distinct tags of one write. Every driver refuses the same tags, so an application
 * that runs on the array driver in development fails the way it would on Redis.
 */
function entryTags(tags: Iterable<string>): string[] {
	const distinct = Array.from(new Set(tags));

	wellFormedTags(distinct);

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

/** Invalidations have no entry cardinality limit, including expanded workspace aliases. */
function invalidationTags(tags: Iterable<string>): string[] {
	const distinct = Array.from(new Set(tags));

	wellFormedTags(distinct);

	if (
		distinct.some((tag) => typeof tag !== 'string' || Buffer.byteLength(tag) > CACHE_TAG_MAX_BYTES)
	) {
		throw new RangeError(`Cache tags support at most ${CACHE_TAG_MAX_BYTES} bytes each.`);
	}

	return distinct;
}

function wellFormedTags(tags: readonly unknown[]): void {
	for (const tag of tags) {
		if (typeof tag === 'string') {
			assertWellFormed(tag);
		}
	}
}

/** A stored value serves a tagged read only when it carries every tag the reader asked for. */
function carriesTags(stored: ReadonlySet<string>, requested: readonly string[]): boolean {
	return requested.every((tag) => stored.has(tag));
}

export {
	assertWellFormed,
	notWellFormed,
	CACHE_ENTRY_MAX_TAGS,
	CACHE_KEY_MAX_BYTES,
	CACHE_SCOPE_RESERVED_BYTES,
	CACHE_TAG_MAX_BYTES,
	carriesTags,
	entryTags,
	invalidationTags,
};
