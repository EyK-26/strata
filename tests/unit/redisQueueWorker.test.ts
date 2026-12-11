import { describe, expect, test } from 'bun:test';

import { parseQueueJobEnvelope } from '@getstrata/core/queue/redisQueue';

describe('parseQueueJobEnvelope', () => {
	test('returns null for malformed JSON', () => {
		expect(parseQueueJobEnvelope('{not-json')).toBeNull();
	});

	test('returns null when job name is missing', () => {
		expect(parseQueueJobEnvelope(JSON.stringify({ payload: {} }))).toBeNull();
	});

	test('parses an envelope for a job this worker does not know', () => {
		// Running it records a failed job under this name, retryable once the job is deployed.
		expect(
			parseQueueJobEnvelope(JSON.stringify({ name: 'missing.job', payload: {}, attempts: 0 })),
		).toEqual({ name: 'missing.job', payload: {}, attempts: 0, jobId: undefined });
	});
});
