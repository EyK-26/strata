import type { CacheStore } from './store';

/** The partition for the current call, or null for the application-wide cache. */
type CacheScopeResolver = () => string | null;

interface ScopedCacheStoreOptions {
	/** Distinct tags the wrapped store accepts per entry, if it has a limit. */
	readonly maxStoreTags?: number;
}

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
		private readonly options: ScopedCacheStoreOptions = {},
	) {}

	/** The current partition; one that could spell a global or alias name is refused. */
	private scope(): string | null {
		const scope = this.resolveScope();

		if (scope !== null && (scope.startsWith(GLOBAL) || scope.startsWith(ALIAS))) {
			throw new TypeError('Cache scope collides with a reserved cache namespace.');
		}

		return scope;
	}

	close(): void | Promise<void> {
		return this.inner.close?.();
	}

	get<T>(key: string): Promise<T | undefined> {
		const scope = this.scope();

		return this.inner.get<T>(scope === null ? globalKey(key) : scopedKey(scope, key));
	}

	set<T>(key: string, value: T, ttlMs?: number | null, tags: string[] = []): Promise<void> {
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
	): Promise<T> {
		const scope = this.scope();

		if (scope === null) {
			return this.inner.getOrSetTagged(globalKey(key), loader, globalTags(tags), ttlMs);
		}

		const overflow = this.tagCapacityError(tags);

		if (overflow) {
			return Promise.reject(overflow);
		}

		return this.inner.getOrSetTagged(scopedKey(scope, key), loader, memberTags(scope, tags), ttlMs);
	}

	attachTags(key: string, tags: string[]): Promise<void> {
		const scope = this.scope();

		if (scope === null) {
			return this.inner.attachTags(globalKey(key), globalTags(tags));
		}

		const overflow = this.tagCapacityError(tags);

		if (overflow) {
			return Promise.reject(overflow);
		}

		return this.inner.attachTags(scopedKey(scope, key), [
			...scopedTags(scope, tags),
			...crossPartitionTags(tags),
		]);
	}

	/** Within a scope, flushes that partition; without one, the tags in every partition. */
	flushTags(tags: string[]): Promise<number> {
		const scope = this.scope();

		return this.inner.flushTags(
			scope === null ? [...globalTags(tags), ...crossPartitionTags(tags)] : scopedTags(scope, tags),
		);
	}

	invalidate(key: string): Promise<boolean> {
		const scope = this.scope();

		return this.inner.invalidate(scope === null ? globalKey(key) : scopedKey(scope, key));
	}

	invalidateByPrefix(prefix: string): Promise<number> {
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
		const { maxStoreTags } = this.options;

		if (maxStoreTags === undefined) {
			return undefined;
		}

		const allowed = Math.floor((maxStoreTags - 1) / 2);

		const requested = new Set(tags).size;

		if (requested <= allowed) {
			return undefined;
		}

		return new RangeError(
			`Tenant-scoped cache entries support at most ${allowed} tags on this store ` +
				`(each tag is kept per tenant and across tenants); received ${requested}.`,
		);
	}

	/** Entry counts are kept per store, not per scope, so this reports the whole store. */
	size(): Promise<number> {
		return this.inner.size();
	}
}

/**
 * The application-wide cache has its own namespace. Partition scopes are canonical
 * (`tenant:<id>`) and aliases start with `scope:*:`, so no global key or tag can spell a
 * partition's entry, tag, alias or membership tag, and no partition can spell a global one.
 */
const GLOBAL = 'global:';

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

export type { CacheScopeResolver, ScopedCacheStoreOptions };
export { ScopedCacheStore };
