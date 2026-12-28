import { expect, test } from 'bun:test';

import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { createServiceToken } from '#core/contracts/token';
import { createDatabaseBindings } from '#core/database/bindings';
import type { DatabaseSession } from '#core/database/session';
import { createSqlOutboxBindings } from '#core/events/outbox/index';
import { createApplication } from '#core/runtime/application';

import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

const operationsSession = createServiceToken<DatabaseSession>('outbox.operations');

test('an outbox with workspaces refuses to start without an explicit operations binding', () => {
	const invoke = async () => {
		throw new Error('Unconfigured operations must not admit application work.');
	};

	expect(() =>
		createSqlOutboxBindings({ connection: 'main', invoke, workspaces: true, listeners: [] }),
	).toThrow('An outbox with workspaces requires a distinct operations connection.');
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
				workspaces: true,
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
			invoke: (envelope, work) => createPersistenceInvocation(app)(envelope, work),
			operations: {
				connection: 'operations',
				invoke: (envelope, work) =>
					createPersistenceInvocation(app, operationsSession)(envelope, work),
			},
			workspaces: true,
			listeners: [],
		});

		app = createApplication({
			providers: [],
			services: [
				...bindings.services,
				...createDatabaseBindings({
					main: { ...UNOPENED_POSTGRES, max: 1 },
					...(mode === 'single-operations'
						? {
								operations: {
									connection: { ...UNOPENED_POSTGRES, max: 1 },
									token: operationsSession,
								},
							}
						: {}),
					preparation: [bindings.token],
				}),
			],
		});
		try {
			await expect(app.start()).rejects.toThrow(
				mode === 'missing-operations'
					? 'Outbox operations connection is not configured.'
					: 'Outbox workers with workspaces require at least two configured connections.',
			);
		} finally {
			expect((await app.stop()).successful).toBe(true);
		}
	});
}
