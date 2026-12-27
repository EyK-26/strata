import { expect, test } from 'bun:test';

import { createDeferredServices } from '#core/contracts/token';
import { InvalidateCacheTagsJob } from '#core/jobs/invalidateCacheTagsJob';
import type { JobContext } from '#core/queue/index';

const bareContext = (): JobContext => ({
	jobId: 'job-1',
	signal: new AbortController().signal,
	services: createDeferredServices('unused').services,
});

test('cache tag invalidation refuses to run without a constructor or invocation cache', async () => {
	const job = new InvalidateCacheTagsJob();

	for (const context of [undefined, bareContext()]) {
		await expect(job.handle({ tags: ['reports'], scope: null }, context)).rejects.toThrow(
			'Cache invalidation requires an explicit invocation cache.',
		);
	}
});
