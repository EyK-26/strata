import { expect, test } from 'bun:test';
import { AsyncResource } from 'node:async_hooks';

import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import { createAppSchedule } from '@getstrata/bootstrap/schedule';
import { createCacheStore } from '@getstrata/core/cache/createCacheStore';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { CORE_EXECUTION_OPERATIONS_TOKEN } from '@getstrata/core/contracts/executionOperations';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '@getstrata/core/contracts/executionOwnership';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { DB, defineModel, field } from '@getstrata/core/database/model';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import {
	createQueueHandoff,
	createSystemQueueServices,
} from '@getstrata/core/queue/createAppQueue';
import { createApplication } from '@getstrata/core/runtime/application';
import { generatedRlsBootstrapSql } from '@getstrata/core/tenant/enableTenantRls';
import { createScopedPolicy } from '@getstrata/core/tenant/scopedDatabasePolicy';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';
import { withIsolatedPostgres } from '../../helpers/isolatedPostgres';

class ScopeFolder extends defineModel({
	table: 'scope_folders',
	fields: { id: field.number(), name: field.string() },
}) {
	static $timestamps = false;
}

class ScopeDocument extends defineModel({
	table: 'scope_documents',
	fields: {
		id: field.number(),
		folder_id: field.number(),
		body: field.string(),
		deleted_at: field.nullable(field.timestamp()),
	},
	softDeletes: true,
}) {
	static $timestamps = false;
	static $fillable = ['body', 'folder_id'] as const;
	folder() {
		return this.belongsTo(ScopeFolder, 'folder_id');
	}
}

const models = [ScopeFolder, ScopeDocument];

const NO_SCOPE = 'Queries require an active model scope';

test('model selection checks live execution authority before invoking the callback', async () => {
	const definition = { default: 'main', models };

	await withIsolatedBoundDatabase(
		'model_authority',
		{ definition, extraConnections: ['secondary'] },
		async (database, invoke) => {
			const secondary = database.connection('secondary');

			for (const selected of [database, secondary]) {
				await selected.execute({
					text: 'CREATE TABLE scope_folders (id INTEGER PRIMARY KEY, name TEXT)',
					params: [],
				});
			}

			await database.execute({
				text: "INSERT INTO scope_folders VALUES (1, 'main')",
				params: [],
			});
			await secondary.execute({
				text: "INSERT INTO scope_folders VALUES (1, 'secondary')",
				params: [],
			});

			let invoked = false;

			const work = () => {
				invoked = true;
			};

			// A structural copy has exactly the same callable properties, with no identity.
			await expect(DB.run({ ...database }, work)).rejects.toThrow('scope is not active');
			await expect(Reflect.apply(DB.run, DB, [database, null])).rejects.toThrow(
				'Model scope callback must be a function',
			);

			const expired = await invoke((root) => root);

			await expect(DB.run(expired, work)).rejects.toThrow();
			await invoke(async () => {
				await expect(DB.run(database, work)).rejects.toThrow();
			});
			expect(invoked).toBe(false);

			await DB.run(database, async () => {
				const main = ScopeFolder.query();

				await DB.run(secondary, async () => {
					expect((await ScopeFolder.findOrFail(1)).data.name).toBe('secondary');
					expect((await main.first())?.data.name).toBe('main');
				});
				await expect(
					DB.run(secondary, () => {
						throw new Error('selection callback failed');
					}),
				).rejects.toThrow('selection callback failed');
				expect((await ScopeFolder.findOrFail(1)).data.name).toBe('main');

				await database.transaction(async () => {
					expect((await ScopeFolder.findOrFail(1)).data.name).toBe('main');
					await expect(DB.run(secondary, work)).rejects.toThrow('scope is not active');
					await expect(main.first()).rejects.toThrow('scope is not active');
				});
			});
			expect(invoked).toBe(false);

			await database.transaction(async (tx) => {
				expect(() => ScopeFolder.query()).toThrow(NO_SCOPE);
				const selected = await DB.run(tx, () => ScopeFolder.findOrFail(1));

				expect(selected.data.name).toBe('main');
			});
			expect(() => ScopeFolder.query()).toThrow(NO_SCOPE);

			const detached = Promise.withResolvers<void>();

			await DB.run(database, () => {
				queueMicrotask(() => {
					try {
						expect(() => ScopeFolder.query()).toThrow(NO_SCOPE);
						detached.resolve();
					} catch (error) {
						detached.reject(error);
					}
				});
			});
			await detached.promise;
		},
	);
});

test('independent applications suspend caller authority and native delivery restores only its owner', async () => {
	await withIsolatedPostgres(async (postgres) => {
		const makeApplication = () =>
			createApplication({
				providers: [],
				services: createDatabaseBindings({
					default: 'main',
					connections: { main: { url: postgres.url } },
					models,
				}),
			});

		const app = makeApplication();

		const independent = makeApplication();

		const external = new AsyncResource('model-selection-delivery', { requireManualDestroy: true });

		try {
			await Promise.all([app.start(), independent.start()]);
			await app.run(async (scope) => {
				const database = scope.resolve(DATABASE_SESSION_TOKEN);

				const operations = scope.resolve(CORE_EXECUTION_OPERATIONS_TOKEN);

				const ownership = scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN);

				await database.execute({
					text: 'CREATE TABLE scope_folders (id INTEGER PRIMARY KEY, name TEXT)',
					params: [],
				});

				const policy = createScopedPolicy(ownership, scope.context, database);

				await policy.run(database, { kind: 'identifier', identifier: 41 }, async (identifier) => {
					await independent.run(async () => {
						await operations.operation(async () => {
							expect(() => ScopeFolder.query()).toThrow(NO_SCOPE);
							await expect(DB.run(identifier, () => ScopeFolder.count())).rejects.toThrow(
								'scope is not active',
							);
						});
					});
				});

				await DB.run(database, async () => {
					const selected = await ownership.joined(async (task) => {
						const continuation = task.bindNative(() => ScopeFolder.count());

						return independent.run(async (nested) => {
							expect(() => ScopeFolder.query()).toThrow(NO_SCOPE);
							await expect(DB.run(database, () => ScopeFolder.count())).rejects.toThrow(
								'APPLICATION_SCOPE_EXPIRED',
							);
							const other = nested.resolve(DATABASE_SESSION_TOKEN);

							return DB.run(other, async () => {
								await expect(database.execute({ text: 'SELECT 1', params: [] })).rejects.toThrow(
									'APPLICATION_SCOPE_EXPIRED',
								);
								await operations.operation(async () => {
									expect(() => ScopeFolder.query()).toThrow(NO_SCOPE);
									await expect(DB.run(other, () => ScopeFolder.count())).rejects.toThrow(
										'APPLICATION_SCOPE_EXPIRED',
									);
									expect(await DB.run(database, () => ScopeFolder.count())).toBe(0);
								});
								expect(await external.runInAsyncScope(continuation)).toBe(0);
								expect(await continuation()).toBe(0);

								return ScopeFolder.count();
							});
						});
					});

					expect(selected.body).toEqual({ ok: true, value: 0 });
					expect(await ScopeFolder.count()).toBe(0);

					await ownership.afterCommit(async () => {
						expect(() => ScopeFolder.query()).toThrow(NO_SCOPE);
						await DB.run(database, async () => {
							await ownership.afterCommit(async () => {
								expect(() => ScopeFolder.query()).toThrow(NO_SCOPE);
							});
						});
					});
				});
			});
		} finally {
			external.emitDestroy();
			const stopped = await Promise.all([app.stop(), independent.stop()]);

			expect(stopped.every(({ successful }) => successful)).toBe(true);
		}
	}, 'model_native');
});

test('independent RLS transactions select only the verified tenant and reject privileged scopes', () =>
	withIsolatedPostgres(async (postgres) => {
		const admin = new SQL({ ...postgresUrlOptions(postgres.url), max: 1 });

		const role = `strata_scope_${crypto.randomUUID().replaceAll('-', '')}`;

		const password = crypto.randomUUID();

		const runtime = new URL(postgres.url);

		runtime.username = role;
		runtime.password = password;

		const operations = createServiceToken<DatabaseSession>('scoped-model.operations');

		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				connections: { main: { url: runtime.href }, operations: { url: postgres.url } },
				isolated: { connection: 'operations', token: operations },
				models,
			}),
		});

		await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS`);
		try {
			await admin.unsafe(`
				CREATE TABLE tenant (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, status TEXT NOT NULL);
				INSERT INTO tenant VALUES (1, 'one', 'active'), (2, 'two', 'active');
				CREATE TABLE scope_folders (
					tenant_id INTEGER NOT NULL,
					id INTEGER NOT NULL,
					name TEXT NOT NULL,
					PRIMARY KEY (tenant_id, id)
				);
				CREATE TABLE scope_documents (
					tenant_id INTEGER NOT NULL,
					id INTEGER GENERATED BY DEFAULT AS IDENTITY,
					folder_id INTEGER NOT NULL,
					body TEXT NOT NULL,
					deleted_at TIMESTAMPTZ,
					PRIMARY KEY (tenant_id, id),
					FOREIGN KEY (tenant_id, folder_id) REFERENCES scope_folders (tenant_id, id)
				);
				INSERT INTO scope_folders VALUES (1, 1, 'one'), (2, 1, 'two');
				INSERT INTO scope_documents (tenant_id, id, folder_id, body)
					VALUES (1, 100, 1, 'one'), (2, 100, 1, 'two');
				${generatedRlsBootstrapSql(['scope_folders', 'scope_documents'])}
				ALTER TABLE scope_documents ALTER COLUMN tenant_id SET DEFAULT app_current_tenant_id();
				GRANT SELECT, INSERT, UPDATE, DELETE ON scope_folders, scope_documents TO ${role};
				GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${role};
			`);
			await app.start();

			const invoke = createPersistenceInvocation(app, 'main');

			const invokeOperations = createPersistenceInvocation(app, operations);

			await invoke({ kind: 'command' }, async ({ database }) => {
				const [authority] = await database.execute<{ rolsuper: boolean; rolbypassrls: boolean }>({
					text: 'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
					params: [],
				});

				expect(authority).toEqual({ rolsuper: false, rolbypassrls: false });
				expect(await database.model(ScopeDocument).count()).toBe(0);
			});
			await invokeOperations(
				{ kind: 'command', tenant: { id: 1 } },
				async ({ database, policy }) => {
					expect(await database.model(ScopeDocument).count()).toBe(2);
					await expect(DB.run(database, () => ScopeDocument.count())).rejects.toThrow(
						'scope is not active',
					);
					await policy.run(database, { kind: 'tenant', tenantId: 1 }, async (privileged) => {
						expect(() => ScopeDocument.query()).toThrow(NO_SCOPE);
						expect(await privileged.model(ScopeDocument).count()).toBe(2);
					});
				},
			);

			const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];

			const useTenant = (tenantId: number, label: string) =>
				invoke({ kind: 'command', tenant: { id: tenantId } }, ({ database, policy }) =>
					policy.run(database, { kind: 'tenant', tenantId }, async (tx) => {
						entered[tenantId - 1]?.resolve();
						await Promise.all(entered.map(({ promise }) => promise));

						const row = await ScopeDocument.with('folder').where({ id: 100 }).first();

						expect(row?.data.body).toBe(label);
						expect(row?.loaded('folder')?.data.name).toBe(label);
						expect(await ScopeDocument.count()).toBe(1);

						await policy.run(tx, { kind: 'identifier', identifier: 100 }, async (identifier) => {
							expect(() => ScopeDocument.query()).toThrow(NO_SCOPE);
							await expect(DB.run(identifier, () => ScopeDocument.count())).rejects.toThrow(
								'scope is not active',
							);
							expect(await identifier.model(ScopeDocument).count()).toBe(0);
						});
						await DB.transaction(async (child) => {
							await ScopeDocument.create({ body: 'rolled back', folder_id: 1 });
							expect(await ScopeDocument.count()).toBe(2);
							child.requestRollback();
						});
						expect(await ScopeDocument.count()).toBe(1);
						const restored = await ScopeDocument.create({ body: label, folder_id: 1 });

						await restored.update({ body: `${label} updated` });
						expect(await restored.delete()).toBe(true);
						expect(await ScopeDocument.count()).toBe(1);
						expect(await ScopeDocument.query().onlyTrashed().count()).toBe(1);
						expect((await restored.restore())?.data.body).toBe(`${label} updated`);
						expect(await ScopeDocument.count()).toBe(2);
					}),
				).finally(() => entered[tenantId - 1]?.resolve());

			// Await both results before closing the application even if one tenant fails.
			const outcomes = await Promise.allSettled([useTenant(1, 'one'), useTenant(2, 'two')]);

			expect(outcomes).toEqual([
				{ status: 'fulfilled', value: undefined },
				{ status: 'fulfilled', value: undefined },
			]);
			await invokeOperations({ kind: 'command' }, async ({ database }) => {
				expect(await database.model(ScopeDocument).count()).toBe(4);
			});

			const cache = new CacheRepository(
				createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }),
			);

			const schedule = createAppSchedule({
				environment: {},
				invoke,
				operations: invokeOperations,
				auditExport: async () => 0,
			});

			const controller = new AbortController();

			try {
				schedule.forEachTenant('* * * * *', 'model-scope', async ({ tenant }) => {
					const entry = await ScopeDocument.findOrFail(100);

					expect(entry.data.body).toBe(tenant.slug);
					await cache.put('model-scope', entry.data.body);
				});
				const [task] = schedule.tasksList();

				if (!task) {
					throw new Error('Missing fixture scheduled task');
				}

				await task.run({
					taskName: 'model-scope',
					occurrenceId: 'model-scope-occurrence',
					scheduledAt: new Date(),
					signal: controller.signal,
					assertOwnership: async () => {},
				});
				expect(await cache.get('model-scope')).toBeUndefined();

				const handoff = createQueueHandoff({
					key: crypto.getRandomValues(new Uint8Array(32)),
					audience: 'model-scope-fixture',
				});

				const job = { name: 'model-scope', payload: {} };

				const services = createSystemQueueServices(invoke, {
					handoff,
					resolveTenant: async (id) => ({ id, slug: id === 1 ? 'one' : 'two' }),
				});

				for (const [id, label] of [
					[1, 'one'],
					[2, 'two'],
				] as const) {
					await services.runAttempt(
						{
							...job,
							handoff: handoff.seal(job.name, job.payload, {
								actor: { kind: 'system', policy: 'fixture.model-scope' },
								tenant: { id },
							}),
						},
						{ jobId: `model-scope-${id}`, signal: controller.signal },
						async ({ withTenantDatabase }) => {
							expect(() => ScopeDocument.query()).toThrow(NO_SCOPE);

							if (!withTenantDatabase) {
								throw new Error('Missing verified tenant database capability');
							}

							await withTenantDatabase(async () => {
								expect((await ScopeDocument.findOrFail(100)).data.body).toBe(label);
								expect(await cache.get('model-scope')).toBe(label);
							});
						},
					);
				}
			} finally {
				await cache.close();
			}
		} finally {
			try {
				try {
					expect((await app.stop()).successful).toBe(true);
				} finally {
					await admin.unsafe(`DROP OWNED BY ${role}`);
					await admin.unsafe(`DROP ROLE ${role}`);
				}
			} finally {
				await admin.close();
			}
		}
	}, 'model_policy'));
