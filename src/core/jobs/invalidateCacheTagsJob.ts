import type { CacheLike } from '../../types/services';
import { runInCacheScope } from '../cache/tenantCacheScope';
import { Job, type JobContext } from '../queue';

interface InvalidateCacheTagsPayload {
	tags: string[];
	/**
	 * Cache partition of the write that enqueued this job (null for the application-wide
	 * cache). Omitted by producers that predate tenant-scoped caching.
	 */
	scope?: string | null;
}

class InvalidateCacheTagsJob extends Job<InvalidateCacheTagsPayload> {
	static override readonly jobName = 'cache.invalidate-tags';
	constructor(private readonly cache?: CacheLike) {
		super();
	}

	override async handle(payload: InvalidateCacheTagsPayload, context?: JobContext): Promise<void> {
		const cache = this.cache ?? context?.cache;

		if (!cache) {
			throw new Error('Cache invalidation requires an explicit invocation cache.');
		}

		const flush = async () => {
			await cache.tags(...payload.tags).flush();
		};

		// System jobs run without tenant context, so flush where the write happened.
		await (payload.scope === undefined ? flush() : runInCacheScope(payload.scope, flush));
	}
}

export { InvalidateCacheTagsJob };
export default InvalidateCacheTagsJob;
export type { InvalidateCacheTagsPayload };
