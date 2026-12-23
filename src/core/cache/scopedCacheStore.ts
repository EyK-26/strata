import {
	CACHE_ENTRY_MAX_TAGS,
	CACHE_KEY_MAX_BYTES,
	CACHE_SCOPE_RESERVED_BYTES,
	CACHE_TAG_MAX_BYTES,
	notWellFormed,
} from './entryTags';
import type { CacheStore, LockWork, Refresh } from './store';

/** The partition for the current call, or null for the application-wide cache. */
type CacheScopeResolver = () => string | null;

/**
 * Partitions any cache store by a scope resolved on every call. Keys and tags are
 * qualified with the scope, and each scoped entry joins a membership tag so the
 * scope can be cleared without touching other partitions. With no scope, calls use the
 * application-wide cache, whose keys and tags live in their own `global:` namespace.
 *
 * Scoped entries also carry a cross-partition alias of each tag. A tag flush made with
 * no scope (system work such as commands, scheduled tasks and system jobs) therefore
 * reaches every partition: a write outside any tenant cannot leave tenant copies stale.
 */
class ScopedCacheStore implements CacheStore {
	constructor(
		private readonly inner: CacheStore,
		private readonly resolveScope: CacheScopeResolver,
	) {}

	/** The current partition; one that could spell a global or alias name is refused. */
	private scope(): string | null {
		const scope = this.resolveScope();

		if (scope !== null && (scope.startsWith(GLOBAL) || scope.startsWith(ALIAS))) {
			throw new TypeError('Cache scope collides with a reserved cache namespace.');
		}

		return scope;
	}

	async lock<T>(key: string, leaseMs: number, work: LockWork<T>) {
		const invalid = invalidInput(key);

		if (invalid) {
			throw invalid;
		}

		if (!key || typeof key !== 'string') {
			throw new TypeError('Expected a nonempty lock name.');
		}

		const scope = this.scope();

		return this.inner.lock(scope === null ? globalKey(key) : scopedKey(scope, key), leaseMs, work);
	}
	close(): void | Promise<void> {
		return this.inner.close?.();
	}

	get<T>(key: string): Promise<T | undefined> {
		const invalid = invalidInput(key);

		if (invalid) {
			return Promise.reject(invalid);
		}

		const scope = this.scope();

		return this.inner.get<T>(scope === null ? globalKey(key) : scopedKey(scope, key));
	}

	set<T>(key: string, value: T, ttlMs?: number | null, tags: string[] = []): Promise<void> {
		const invalid = invalidInput(key, tags);

		if (invalid) {
			return Promise.reject(invalid);
		}

		const scope = this.scope();

		if (scope === null) {
			return this.inner.set(globalKey(key), value, ttlMs, globalTags(tags));
		}

		const overflow = this.tagCapacityError(tags);

		if (overflow) {
			return Promise.reject(overflow);
		}

		return this.inner.set(scopedKey(scope, key), value, ttlMs, memberTags(scope, tags));
	}

	getOrSet<T>(
		key: string,
		loader: (signal?: AbortSignal) => Promise<T>,
		ttlMs?: number | null,
	): Promise<T> {
		const invalid = invalidInput(key);

		if (invalid) {
			return Promise.reject(invalid);
		}

		const scope = this.scope();

		if (scope === null) {
			return this.inner.getOrSet(globalKey(key), loader, ttlMs);
		}

		return this.inner.getOrSetTagged(scopedKey(scope, key), loader, memberTags(scope, []), ttlMs);
	}

	getOrSetTagged<T>(
		key: string,
		loader: (signal?: AbortSignal) => Promise<T>,
		tags: string[],
		ttlMs?: number | null,
		refresh?: Refresh<T>,
	): Promise<T> {
		const invalid = invalidInput(key, tags);

		if (invalid) {
			return Promise.reject(invalid);
		}

		const scope = this.scope();

		if (scope === null) {
			return this.inner.getOrSetTagged(globalKey(key), loader, globalTags(tags), ttlMs, refresh);
		}

		const overflow = this.tagCapacityError(tags);

		if (overflow) {
			return Promise.reject(overflow);
		}

		return this.inner.getOrSetTagged(
			scopedKey(scope, key),
			loader,
			memberTags(scope, tags),
			ttlMs,
			refresh,
		);
	}

	/** Within a scope, flushes that partition; without one, the tags in every partition. */
	flushTags(tags: string[]): Promise<void> {
		const invalid = invalidInput(undefined, tags);

		if (invalid) {
			return Promise.reject(invalid);
		}

		const scope = this.scope();

		return this.inner.flushTags(
			scope === null ? [...globalTags(tags), ...crossPartitionTags(tags)] : scopedTags(scope, tags),
		);
	}

	invalidate(key: string): Promise<boolean> {
		const invalid = invalidInput(key);

		if (invalid) {
			return Promise.reject(invalid);
		}

		const scope = this.scope();

		return this.inner.invalidate(scope === null ? globalKey(key) : scopedKey(scope, key));
	}

	invalidateByPrefix(prefix: string): Promise<void> {
		const invalid = invalidInput(prefix);

		if (invalid) {
			return Promise.reject(invalid);
		}

		const scope = this.scope();

		return this.inner.invalidateByPrefix(
			scope === null ? globalKey(prefix) : scopedKey(scope, prefix),
		);
	}

	/** Clears only the current scope; without one, the whole application cache. */
	async clear(): Promise<void> {
		const scope = this.scope();

		if (scope === null) {
			await this.inner.clear();

			return;
		}

		await this.inner.flushTags([membershipTag(scope)]);
	}

	/**
	 * Each application tag is stored twice on a scoped entry (in its partition and as a
	 * cross-partition alias) next to one membership tag. Report a limit the caller can act
	 * on instead of the wrapped store's raw count.
	 */
	private tagCapacityError(tags: readonly string[]): RangeError | undefined {
		const requested = new Set(tags).size;

		if (requested <= TENANT_ENTRY_MAX_TAGS) {
			return undefined;
		}

		return new RangeError(
			`Tenant-scoped cache entries support at most ${TENANT_ENTRY_MAX_TAGS} tags ` +
				`(each tag is kept per tenant and across tenants); received ${requested}.`,
		);
	}

	/** Entry counts are kept per store, not per scope, so this reports the whole store. */
	size(): Promise<number> {
		return this.inner.size();
	}
}

/** The longest key an application can pass, in every scope: the rest holds the scope. */
const SCOPED_KEY_MAX_BYTES = CACHE_KEY_MAX_BYTES - CACHE_SCOPE_RESERVED_BYTES;

/** The longest tag an application can pass, in every scope: the rest holds the scope. */
const SCOPED_TAG_MAX_BYTES = CACHE_TAG_MAX_BYTES - CACHE_SCOPE_RESERVED_BYTES;

/**
 * Checks what the application passed, before a scope is prepended, so the limits do not
 * depend on the scope and a store never sees a key or tag it would have to refuse. The
 * longest prefix (`tenant:<safe integer>:tag:`) is 28 bytes, within the reserve.
 */
function invalidInput(key: string | undefined, tags: readonly string[] = []): Error | undefined {
	// The wrapped store reports keys and tags that are not strings, with its own errors.
	if (typeof key === 'string') {
		if (Buffer.byteLength(key) > SCOPED_KEY_MAX_BYTES) {
			return new RangeError(
				`Cache keys support at most ${SCOPED_KEY_MAX_BYTES} UTF-8 bytes in a tenant-scoped cache.`,
			);
		}

		const malformed = notWellFormed(key);

		if (malformed) {
			return malformed;
		}
	}

	for (const tag of Array.isArray(tags) ? tags : []) {
		if (typeof tag === 'string') {
			if (Buffer.byteLength(tag) > SCOPED_TAG_MAX_BYTES) {
				return new RangeError(
					`Cache tags support at most ${SCOPED_TAG_MAX_BYTES} UTF-8 bytes in a tenant-scoped cache.`,
				);
			}

			const malformed = notWellFormed(tag);

			if (malformed) {
				return malformed;
			}
		}
	}

	return undefined;
}

/**
 * The application-wide cache has its own namespace. Partition scopes are canonical
 * (`tenant:<id>`) and aliases start with `scope:*:`, so no global key or tag can spell a
 * partition's entry, tag, alias or membership tag, and no partition can spell a global one.
 */
const GLOBAL = 'global:';

/** A scoped entry keeps each tag twice (per tenant and across tenants) plus its membership tag. */
const TENANT_ENTRY_MAX_TAGS = Math.floor((CACHE_ENTRY_MAX_TAGS - 1) / 2);

const ALIAS = 'scope:*:';

function globalKey(key: string): string {
	return `${GLOBAL}${key}`;
}

function globalTags(tags: readonly string[]): string[] {
	return tags.map((tag) => `${GLOBAL}tag:${tag}`);
}

function scopedKey(scope: string, key: string): string {
	return `${scope}:${key}`;
}

function scopedTags(scope: string, tags: readonly string[]): string[] {
	return tags.map((tag) => `${scope}:tag:${tag}`);
}

function crossPartitionTags(tags: readonly string[]): string[] {
	return tags.map((tag) => `${ALIAS}tag:${tag}`);
}

function membershipTag(scope: string): string {
	return `${scope}:all`;
}

function memberTags(scope: string, tags: readonly string[]): string[] {
	return [...scopedTags(scope, tags), ...crossPartitionTags(tags), membershipTag(scope)];
}

export type { CacheScopeResolver };
export { ScopedCacheStore };
