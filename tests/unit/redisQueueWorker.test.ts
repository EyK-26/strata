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
			parseQueueJobEnvelope(
				JSON.stringify({ name: 'missing.job', jobId: 'missing-1', payload: {}, attempts: 0 }),
			),
		).toEqual({ name: 'missing.job', payload: {}, attempts: 0, jobId: 'missing-1' });
	});

	test.each([
		['a job id', { name: 'job', payload: {}, attempts: 0 }],
		['an empty job id', { name: 'job', jobId: '', payload: {}, attempts: 0 }],
		['an attempt count', { name: 'job', jobId: 'job-1', payload: {} }],
		['a numeric attempt count', { name: 'job', jobId: 'job-1', payload: {}, attempts: '0' }],
		['a payload', { name: 'job', jobId: 'job-1', attempts: 0 }],
		['a payload record', { name: 'job', jobId: 'job-1', payload: [], attempts: 0 }],
	])('returns null for an envelope without %s', (_label, envelope) => {
		expect(parseQueueJobEnvelope(JSON.stringify(envelope))).toBeNull();
	});
});
