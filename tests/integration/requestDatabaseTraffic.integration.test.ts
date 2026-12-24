import { describe, expect, test } from 'bun:test';

import {
	createCsrfTokenCookie,
	csrfTokenOptionsFromEnvironment,
} from '@getstrata/core/http/csrfToken';

import { useRlsRequestApplication } from '../helpers/rlsRequestApplication';

// What one request sends to PostgreSQL under row-level security. A change in either direction
// is recorded here in the commit that causes it.

const fixture = useRlsRequestApplication();

/** BEGIN and the scope's `set_config` share a round trip; the query and COMMIT do not. */
const transaction = (...queries: string[]) => ['BEGIN', 'SELECT', ...queries, 'COMMIT'];

/**
 * The credential, the user and the memberships in one transaction, each behind the setting that
 * admits it and sharing its round trip, then the workspace on its own.
 */
const identity = (credential: string) => [
	...transaction(credential, 'SELECT', 'SELECT', 'SELECT', 'SELECT'),
	'SELECT',
];

const workloads = [
	{
		name: 'W1 signed-in session read',
		statements: [...identity('WITH'), ...transaction('SELECT')],
		roundTrips: 9,
		status: 200,
		body: { title: 'first' },
		request: () => new Request('http://app.test/notes', { headers: { cookie: fixture.cookie } }),
	},
	{
		name: 'W2 API token read',
		statements: [...identity('SELECT'), ...transaction('SELECT')],
		roundTrips: 9,
		status: 200,
		body: { title: 'first' },
		request: () =>
			new Request('http://app.test/notes', {
				headers: { authorization: `Bearer ${fixture.token}` },
			}),
	},
	{
		name: 'W3 signed-in write',
		statements: [...identity('WITH'), ...transaction('INSERT')],
		roundTrips: 9,
		status: 201,
		body: { title: 'written' },
		request: () => {
			const csrf = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

			return new Request('http://app.test/notes', {
				method: 'POST',
				headers: {
					cookie: `${fixture.cookie}; ${csrf.cookie.split(';')[0]}`,
					'x-csrf-token': csrf.token,
					origin: 'http://app.test',
					'content-type': 'application/json',
				},
				body: JSON.stringify({ title: 'written' }),
			});
		},
	},
];

describe('database traffic of one request', () => {
	for (const workload of workloads) {
		test(
			workload.name,
			async () => {
				const send = async () => {
					const response = await fixture.handle(workload.request());

					return { status: response.status, body: await response.json() };
				};

				// The first request prepares statements, which costs round trips of its own.
				await send();
				await send();
				const exchange = await fixture.counter.record(send);

				expect(exchange.result).toEqual({ status: workload.status, body: workload.body });
				expect({
					statements: exchange.statements.map((sql) => sql.split(/\s+/)[0]?.toUpperCase()),
					roundTrips: exchange.roundTrips,
				}).toEqual({ statements: workload.statements, roundTrips: workload.roundTrips });
			},
			60_000,
		);
	}
});
