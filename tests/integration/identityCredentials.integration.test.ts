import { expect, test } from 'bun:test';

import { useRlsRequestApplication } from '../helpers/rlsRequestApplication';

// Which credentials the lookups of a request share a transaction for, as the guards of the
// application read them.

const renamed = useRlsRequestApplication({ services: { apiTokenScheme: 'Token' } });

const sessionOnly = useRlsRequestApplication({ guards: ['session'] });

async function statements(fixture: typeof renamed, authorization: string) {
	const exchange = await fixture.counter.record(() =>
		fixture.handle(new Request('http://app.test/notes', { headers: { authorization } })),
	);

	return {
		status: exchange.result.status,
		begins: exchange.statements.filter((sql) => sql === 'BEGIN').length,
	};
}

test('an API token under a scheme of its own is looked up in the shared transaction', async () => {
	// The identity transaction and the workspace transaction.
	expect(await statements(renamed, `Token ${renamed.token}`)).toEqual({ status: 200, begins: 2 });
	expect(await statements(renamed, `Bearer ${renamed.token}`)).toEqual({ status: 401, begins: 0 });
	expect(await statements(renamed, 'Token a.b.c')).toEqual({ status: 401, begins: 0 });
});

test('without the API token guard a bearer credential opens no transaction', async () => {
	expect(await statements(sessionOnly, 'Bearer opaque-token')).toEqual({ status: 401, begins: 0 });
});
