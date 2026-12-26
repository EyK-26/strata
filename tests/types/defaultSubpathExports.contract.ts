import assert from 'node:assert/strict';

import MembershipService from '#core/auth/membershipService';
import CacheRepository from '#core/cache/repository';
import SimpleCache from '#core/cache/simpleCache';
import SimpleCacheStore from '#core/cache/simpleCacheStore';
import { TableQuery as RootTableQuery } from '#core/database/ormRuntime';
import { TableQuery } from '#core/database/tableQuery';
import ExportAuditLogsJob from '#core/jobs/exportAuditLogsJob';
import InvalidateCacheTagsJob from '#core/jobs/invalidateCacheTagsJob';
import FailedJobService from '#core/queue/failedJobService';

// Executed against installed tarballs too; source aliases alone cannot qualify this contract.
for (const value of [
	TableQuery,
	MembershipService,
	CacheRepository,
	SimpleCache,
	SimpleCacheStore,
	ExportAuditLogsJob,
	InvalidateCacheTagsJob,

	FailedJobService,
]) {
	assert.equal(typeof value, 'function');
}

const queryConstructor: typeof TableQuery = TableQuery;

assert.equal(queryConstructor, RootTableQuery);
