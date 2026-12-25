import { expect, test } from 'bun:test';

import { assertFailedJobId, FailedJobService } from '@getstrata/core/queue/failedJobService';

import { queueRetryCommand } from '../../packages/strata-cli/src/queueFailed';

test('failed-job identities validate numeric precision and canonical PostgreSQL BIGINT text', () => {
	for (const id of [1, Number.MAX_SAFE_INTEGER, '1', '9007199254740993', '9223372036854775807']) {
		expect(() => assertFailedJobId(id)).not.toThrow();
	}

	for (const id of [
		0,
		-1,
		0.5,
		NaN,
		Infinity,
		Number.MAX_SAFE_INTEGER + 1,
		'',
		'0',
		'-1',
		'+1',
		'01',
		'1.0',
		'1e2',
		' 1',
		'1 ',
		'9223372036854775808',
		'99999999999999999999',
		null,
		undefined,
		{},
		true,
		1n,
	]) {
		expect(() => assertFailedJobId(id)).toThrow('positive safe integer');
	}
});

test('invalid queue identities fail before lookup, deletion, admission or CLI boot', async () => {
	let reads = 0;

	let deletes = 0;

	let admissions = 0;

	const service = new FailedJobService({
		table: () => ({
			findById: async () => {
				reads++;
				throw new Error('unexpected lookup');
			},
			deleteById: async () => {
				deletes++;

				return true;
			},
			get: async () => [{ id: '9223372036854775808' }],
		}),
	} as never);

	for (const id of [0, Number.MAX_SAFE_INTEGER + 1, '01', '9223372036854775808']) {
		await expect(
			service.retry(id, async () => {
				admissions++;
			}),
		).rejects.toThrow();
		await expect(service.delete(id)).rejects.toThrow();
		await expect(
			service.recordRetryFailure(id, {
				jobName: 'Example',
				jobId: 'example-1',
				payload: {},
				exception: 'failed',
			}),
		).rejects.toThrow('positive safe integer');
	}

	await expect(service.flush()).rejects.toThrow();
	for (const id of ['01', '1e2', '9223372036854775808']) {
		await expect(
			queueRetryCommand(id, async () => {
				throw new Error('must not boot');
			}),
		).rejects.toThrow('positive integer');
	}

	expect({ reads, deletes, admissions }).toEqual({ reads: 0, deletes: 0, admissions: 0 });
});
