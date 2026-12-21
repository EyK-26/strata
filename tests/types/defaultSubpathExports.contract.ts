import assert from 'node:assert/strict';

import { TableQuery as RootTableQuery } from '@getstrata/core';
import MembershipService from '@getstrata/core/auth/membershipService';
import CacheRepository from '@getstrata/core/cache/repository';
import SimpleCache from '@getstrata/core/cache/simpleCache';
import SimpleCacheStore from '@getstrata/core/cache/simpleCacheStore';
import { TableQuery } from '@getstrata/core/database/tableQuery';
import ExportAuditLogsJob from '@getstrata/core/jobs/exportAuditLogsJob';
import InvalidateCacheTagsJob from '@getstrata/core/jobs/invalidateCacheTagsJob';
import FailedJobService from '@getstrata/core/queue/failedJobService';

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
