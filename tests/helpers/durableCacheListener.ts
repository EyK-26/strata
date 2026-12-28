import type { CacheLike } from '#core/cache/tokens';
import { resolveWorkspaceCacheScope } from '#core/cache/workspaceCacheScope';
import type { DurableListener } from '#core/events/outbox/index';
import { InvalidateCacheTagsJob } from '#core/jobs/invalidateCacheTagsJob';

/** A durable consumer of `strata.cache.invalidate-tags`, for tests of outbox delivery. */
export function durableCacheListener(cache: CacheLike): DurableListener {
	return {
		name: 'strata.cache.invalidate-tags.v1',
		event: 'strata.cache.invalidate-tags',
		async handle(event) {
			const { tags } = event.payload as { tags: string[] };

			await new InvalidateCacheTagsJob(cache).handle({ tags, scope: resolveWorkspaceCacheScope() });
		},
	};
}
