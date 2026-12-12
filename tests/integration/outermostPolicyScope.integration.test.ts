import { expect, test } from 'bun:test';

import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import { CORE_EXECUTION_OPERATIONS_TOKEN } from '@getstrata/core/contracts/executionOperations';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '@getstrata/core/contracts/executionOwnership';
import type { EstablishedDatabasePolicy } from '@getstrata/core/contracts/persistence';
import type { SqlStatement } from '@getstrata/core/database/driverPorts';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createScopedPolicy } from '@getstrata/core/tenant/scopedDatabasePolicy';

import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';

type NativeApplication = Awaited<ReturnType<typeof createNativePersistenceApplication>>;

type Settings = {
	tenant: string | null;
	bypass: string | null;
	identifier: string | null;
	pid: number;
};

async function settings(database: DatabaseSession | TransactionSession): Promise<Settings> {
	const [row] = await database.execute<Settings>({
		text: `SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant,
      NULLIF(current_setting('app.bypass_rls', true), '') AS bypass,
      NULLIF(current_setting('app.bypass_identifier', true), '') AS identifier,
      pg_backend_pid() AS pid`,
		params: [],
	});

	if (!row) {
		throw new Error('Expected PostgreSQL settings.');
	}

	return row;
}

function controls(statements: readonly SqlStatement[]) {
	return statements.filter(
		({ text }) =>
			text.includes('set_config(') ||
			text.includes("current_setting('app.tenant_id', true) AS tenant_id"),
	);
}

async function native(
	work: (app: NativeApplication, statements: SqlStatement[], before: Settings) => Promise<void>,
) {
	await withIsolatedPostgres(async (database) => {
		const statements: SqlStatement[] = [];

		const app = await createNativePersistenceApplication(
			{
				default: 'main',
				connections: { main: { driver: 'pgsql', url: database.url, max: 1 } },
			},
			(statement) => {
				statements.push(statement);
			},
		);

		try {
			const before = await app.run(async (selected) => {
				await selected.execute({
					text: `SELECT set_config('app.tenant_id', '17', false),
            set_config('app.bypass_rls', 'false', false),
            set_config('app.bypass_identifier', 'session-identifier', false)`,
					params: [],
				});

				return settings(selected);
			});

			statements.length = 0;
			await work(app, statements, before);
		} finally {
			await app.close();
		}
	}, 'policy_outer_scope');
}

test('root and nested policies retain settings while using only the necessary native round trips', () =>
	native(async (app, statements, before) => {
		const invoke = createPersistenceInvocation(app.application, 'main');

		const policies: EstablishedDatabasePolicy[] = [
			{ kind: 'tenant', tenantId: 1 },
			{ kind: 'bypass' },
			{ kind: 'identifier', identifier: ' pinned ' },
		];

		for (const nested of [false, true]) {
			for (const fail of [false, true]) {
				for (const policy of policies) {
					await invoke({ kind: 'command', tenant: { id: 1 } }, async (ports) => {
						const run = async (selected: DatabaseSession | TransactionSession) => {
							const prior = await settings(selected);

							const start = statements.length;

							const failure = new Error('scope callback failed');

							const running = ports.policy.run(selected, policy, async (child) => {
								const active = await settings(child);

								expect(active).toEqual({
									...prior,
									...(policy.kind === 'tenant'
										? { tenant: '1', bypass: 'false' }
										: policy.kind === 'bypass'
											? { bypass: 'true' }
											: { identifier: 'pinned' }),
								});

								if (fail) {
									throw failure;
								}

								return 'scope-value';
							});

							if (fail) {
								await expect(running).rejects.toBe(failure);
							} else {
								expect(await running).toBe('scope-value');
							}

							const sql = controls(statements.slice(start));

							expect(sql).toHaveLength(nested ? (fail ? 2 : 3) : 1);
							expect(sql.filter(({ text }) => text.includes(' AS tenant_id'))).toHaveLength(
								nested ? 1 : 0,
							);
							expect(await settings(selected)).toEqual(prior);
						};

						if (nested) {
							await ports.database.transaction(run);
						} else {
							await run(ports.database);
						}
					});
					expect(await app.run(settings)).toEqual(before);
				}
			}
		}
	}));

for (const nested of [false, true]) {
	test(`${nested ? 'nested' : 'root'} policy joins actual descendant SQL before restoration or commit`, () =>
		native(async (app, statements, before) => {
			const bodyReturned = deferred();

			const descendantEntered = deferred();

			const release = deferred();

			const events: string[] = [];

			const running = app.application.run({ kind: 'command', tenant: { id: 1 } }, async (scope) => {
				const database = scope.resolve(DATABASE_SESSION_TOKEN);

				const operations = scope.resolve(CORE_EXECUTION_OPERATIONS_TOKEN);

				const policy = createScopedPolicy(
					scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN),
					scope.context,
					database,
				);

				const run = async (selected: DatabaseSession | TransactionSession) => {
					const value = await policy.run(selected, { kind: 'tenant', tenantId: 1 }, (child) => {
						void operations.operation(async () => {
							descendantEntered.resolve();
							await release.promise;
							expect((await settings(child)).tenant).toBe('1');
							events.push('descendant.sql');
						});
						events.push('body.return');
						bodyReturned.resolve();

						return 'joined';
					});

					expect(value).toBe('joined');
					expect(await settings(selected)).toEqual(before);
					events.push('policy.complete');
				};

				return nested ? database.transaction(run) : run(database);
			});

			void running.catch(() => {});
			try {
				await bounded(bodyReturned.promise, 'policy body');
				await bounded(descendantEntered.promise, 'policy descendant');
				await pending(running);
				expect(events).toEqual(['body.return']);
				expect(controls(statements)).toHaveLength(nested ? 2 : 1);
				release.resolve();
				await bounded(running, 'joined policy');
				expect(events).toEqual(['body.return', 'descendant.sql', 'policy.complete']);
				expect(controls(statements)).toHaveLength(nested ? 3 : 1);
				expect(await app.run(settings)).toEqual(before);
			} finally {
				release.resolve();
				await running.catch(() => {});
			}
		}));
}

test('a root facade cannot start a second policy transaction inside an active transaction', () =>
	native(async (app, statements, before) => {
		const invoke = createPersistenceInvocation(app.application, 'main');

		await invoke({ kind: 'command', tenant: { id: 1 } }, ({ database, policy }) =>
			database.transaction(async (outer) => {
				let callbacks = 0;

				await expect(
					policy.run(database, { kind: 'bypass' }, () => {
						callbacks++;
					}),
				).rejects.toMatchObject({ code: 'DATABASE_TRANSACTION_SCOPE' });
				expect(callbacks).toBe(0);
				expect(controls(statements)).toEqual([]);
				expect(await settings(outer)).toEqual(before);
			}),
		);
	}));

test('a failed SQL descendant rolls back its nested policy settings and leaves the outer transaction usable', () =>
	native(async (app, statements, before) => {
		await app.application.run({ kind: 'command', tenant: { id: 1 } }, async (scope) => {
			const database = scope.resolve(DATABASE_SESSION_TOKEN);

			const operations = scope.resolve(CORE_EXECUTION_OPERATIONS_TOKEN);

			const policy = createScopedPolicy(
				scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN),
				scope.context,
				database,
			);

			await database.transaction(async (outer) => {
				const running = policy.run(outer, { kind: 'bypass' }, (child) => {
					void operations
						.operation(() =>
							child.execute({
								text: 'SELECT 1 / 0',
								params: [],
							}),
						)
						.catch(() => {});

					return 'body returned before descendant failure';
				});

				await expect(running).rejects.toBeInstanceOf(Error);
				expect(await settings(outer)).toEqual(before);
				expect(await outer.execute({ text: 'SELECT 42 AS value', params: [] })).toEqual([
					{ value: 42 },
				]);
			});
		});
		expect(controls(statements)).toHaveLength(3);
		expect(await app.run(settings)).toEqual(before);
	}));
