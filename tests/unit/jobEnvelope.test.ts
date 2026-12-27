import { describe, expect, test } from 'bun:test';

import { parseQueueJobEnvelope, serializeQueueJobEnvelope } from '#core/queue/jobEnvelope';

// Running a job this worker does not know records a failed job under its name, retryable once
// the job is deployed, so its envelope is well formed.
const envelope = { name: 'missing.job', payload: { id: 1 }, attempts: 2, jobId: 'missing-1' };

const stored = { version: 2, ...envelope };

describe('stored queue envelopes', () => {
	test('a message is read back as the envelope it was written from', () => {
		const message = serializeQueueJobEnvelope(envelope);

		expect(JSON.parse(message)).toEqual(stored);
		expect(parseQueueJobEnvelope(message)).toEqual(envelope);
	});

	test.each(['{not-json', 'null', '1', 'true', '"text"', '[]', '{}'])(
		'%s is not an envelope',
		(message) => {
			expect(parseQueueJobEnvelope(message)).toBeNull();
		},
	);

	test.each(['version', 'name', 'payload', 'attempts', 'jobId'] as const)(
		'an envelope without its %s is malformed',
		(field) => {
			const { [field]: _omitted, ...rest } = stored;

			expect(parseQueueJobEnvelope(JSON.stringify(rest))).toBeNull();
		},
	);

	test.each([
		{ version: 1 },
		{ version: 3 },
		{ version: '2' },
		{ unknown: true },
		{ name: ' ' },
		{ jobId: '' },
		{ jobId: 1 },
		{ attempts: -1 },
		{ attempts: 0.5 },
		{ attempts: '1' },
		{ payload: null },
		{ payload: 1 },
		{ payload: 'text' },
		{ payload: [] },
		{ handoff: null },
		{ handoff: '' },
		{ handoff: 'x'.repeat(32769) },
	])('an envelope with %j is malformed', (fields) => {
		expect(parseQueueJobEnvelope(JSON.stringify({ ...stored, ...fields }))).toBeNull();
	});
});
