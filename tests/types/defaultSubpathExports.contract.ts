import assert from 'node:assert/strict';

import CacheRepository from '#core/cache/repository';
import SimpleCache from '#core/cache/simpleCache';
import { TableQuery } from '#core/database/tableQuery';
import InvalidateCacheTagsJob from '#core/jobs/invalidateCacheTagsJob';
import FailedJobService from '#core/queue/failedJobService';

// Executed against installed tarballs too; source aliases alone cannot qualify this contract.
for (const value of [
	TableQuery,
	CacheRepository,
	SimpleCache,
	InvalidateCacheTagsJob,

	FailedJobService,
]) {
	assert.equal(typeof value, 'function');
}
