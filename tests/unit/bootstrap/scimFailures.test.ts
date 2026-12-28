import { afterEach, expect, spyOn, test } from 'bun:test';

import { createScimHandler } from '#bootstrap/auth/scim';
import { PersistenceError } from '#core/database/errors';
import { appLogger } from '#core/logging/logger';

const logged = spyOn(appLogger, 'error').mockImplementation(() => {});

afterEach(() => logged.mockClear());

test('an unexpected failure is logged with its cause, and only an outage is a 503', async () => {
	const events: string[] = [];

	const handler = createScimHandler({
		appUrl: 'https://app.test',
		accounts: {} as never,
		definition: { models: {} } as never,
		events: {
			record: (action: string, outcome: string) => events.push(`${action}:${outcome}`),
		} as never,
	});

	const list = async (failure: Error) => {
		const response = await handler(new Request('https://app.test/scim/v2/Users'), {
			established: { workspace: { id: 1 } },
			database: {
				execute: async () => {
					throw failure;
				},
			},
		} as never);

		return [response.status, ((await response.json()) as { detail: string }).detail];
	};

	const outage = new PersistenceError('DATABASE_UNAVAILABLE', {
		cause: { code: 'ERR_POSTGRES_CONNECTION_CLOSED' },
	});

	const fault = new PersistenceError('DATABASE_CHECK_CONSTRAINT');

	expect(await list(outage)).toEqual([503, 'Provisioning is temporarily unavailable.']);
	expect(await list(fault)).toEqual([500, 'Provisioning failed.']);
	expect(logged.mock.calls.map(([, context]) => [context?.status, context?.error])).toEqual([
		[503, outage],
		[500, fault],
	]);
	expect(events).toEqual(['provisioning:unavailable', 'provisioning:unavailable']);
});
