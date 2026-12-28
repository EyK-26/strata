import { runInCacheScope } from '../cache/workspaceCacheScope';
import type { CacheLike } from '../contracts/cache';
import { Job, type JobContext } from '../queue';

interface InvalidateCacheTagsPayload {
	tags: string[];
	/**
	 * Cache partition of the write that enqueued this job; null flushes the tags in every
	 * partition.
	 *
	 * This is an unsigned system job, so the scope is not authenticated. It needs no
	 * authentication: the job can only invalidate (never read or write values), and a null
	 * scope, which system writes legitimately need, already reaches every partition. A
	 * forged scope therefore grants nothing beyond what queue write access already does;
	 * protect the queue transport itself.
	 */
	scope: string | null;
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

		// System jobs run without workspace context, so flush where the write happened.
		await runInCacheScope(payload.scope, flush);
	}
}

export { InvalidateCacheTagsJob };
export default InvalidateCacheTagsJob;
export type { InvalidateCacheTagsPayload };
