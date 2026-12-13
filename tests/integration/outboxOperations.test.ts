import { expect, test } from 'bun:test';

import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { createSqlOutboxBindings } from '@getstrata/core/events/outbox';
import { createApplication } from '@getstrata/core/runtime/application';

import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

test('an RLS outbox refuses to start without an explicit operations binding', () => {
	const invoke = async () => {
		throw new Error('Unconfigured operations must not admit application work.');
	};

	expect(() =>
		createSqlOutboxBindings({ connection: 'main', invoke, tenancy: 'rls', listeners: [] }),
	).toThrow('RLS outbox requires a distinct operations connection.');
});

test('outbox operations validate distinct invocation configuration before acquisition', () => {
	const invoke = async () => {
		throw new Error('Invalid operations must not admit application work.');
	};

	for (const operations of [
		null,
		{},
		{ connection: 'operations' },
		{ connection: 'operations', invoke: false },
		{ connection: 1, invoke },
		{ connection: ' ', invoke },
		{ connection: 'main', invoke },
	]) {
		expect(() =>
			createSqlOutboxBindings({
				connection: 'main',
				invoke,
				tenancy: 'rls',
				listeners: [],
				operations: operations as never,
			}),
		).toThrow('Outbox operations require an invoker and a distinct connection.');
	}
});

for (const mode of ['missing-operations', 'single-operations'] as const) {
	test(`outbox operations refuse ${mode} during canonical graph preparation`, async () => {
		let app!: ReturnType<typeof createApplication>;

		const bindings = createSqlOutboxBindings({
			connection: 'main',
			invoke: (envelope, work) => createPersistenceInvocation(app, 'main')(envelope, work),
			operations: {
				connection: 'operations',
				invoke: (envelope, work) => createPersistenceInvocation(app, 'operations')(envelope, work),
			},
			tenancy: 'rls',
			listeners: [],
		});

		app = createApplication({
			providers: [],
			services: [
				...bindings.services,
				...createDatabaseBindings({
					default: 'main',
					connections: {
						main: { ...UNOPENED_POSTGRES, max: 1 },
						...(mode === 'single-operations'
							? { operations: { ...UNOPENED_POSTGRES, max: 1 } }
							: {}),
					},
					preparation: [bindings.token],
				}),
			],
		});
		try {
			await expect(app.start()).rejects.toThrow(
				mode === 'missing-operations'
					? 'Outbox operations connection is not configured.'
					: 'RLS outbox workers require at least two configured connections.',
			);
		} finally {
			expect((await app.stop()).successful).toBe(true);
		}
	});
}
