import { expect, test } from 'bun:test';

import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { createSqlOutboxBindings } from '@getstrata/core/events/outbox';
import {
	ensurePostgresAppRole,
	generatedRlsBootstrapSql,
	POSTGRES_APP_ROLE_PASSWORD,
} from '@getstrata/core/tenant/enableTenantRls';
import {
	isRlsTenancy,
	isTenancyEnabled,
	readTenancyDriver,
} from '@getstrata/core/tenant/tenancyConfig';
import { currentTenantId } from '@getstrata/core/tenant/tenantContext';
import { SQL } from 'bun';

import { type ApplicationAuthServices, defineApp } from '../../src/bootstrap/application';
import { createApplicationServices } from '../../src/bootstrap/application/services';
import { cacheStoreOptionsFromEnvironment } from '../../src/bootstrap/cacheStoreOptions';
import { createHttpPersistence } from '../../src/bootstrap/httpPersistence';
import { resolveOperationsDatabase } from '../../src/bootstrap/operationsDatabase';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { SqlOutbox } from '../../src/core/events/outbox/sqlOutbox';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';

const unavailable: PersistenceInvocation = async () => {
	throw new Error('Rejected configuration must not invoke persistence.');
};

test('obsolete tenancy is rejected at environment and programmatic entry points', () => {
	const environment = { TENANCY_DRIVER: 'column' };

	for (const read of [readTenancyDriver, isTenancyEnabled, isRlsTenancy]) {
		expect(() => read(environment)).toThrow('TENANCY_DRIVER must be one of rls, none');
	}

	expect(() => defineApp({ tenancy: 'column' } as never)).toThrow('tenancy must be none or rls');
	expect(() => createHttpPersistence(unavailable, { tenancy: 'column' } as never)).toThrow(
		'tenancy must be none or rls',
	);
	expect(() =>
		resolveOperationsDatabase(
			{},
			{ driver: 'pgsql', url: 'postgres://app@localhost/test' },
			'column' as never,
		),
	).toThrow('tenancy must be none or rls');
	expect(() =>
		createSqlOutboxBindings({
			invoke: unavailable,
			connection: 'test',
			tenancy: 'column' as never,
			listeners: [],
		}),
	).toThrow('Explicit outbox owner, connection and tenancy');
	expect(() => new SqlOutbox({ tenancy: 'column' } as never)).toThrow(
		'tenancy must be none or rls',
	);
	expect(() => cacheStoreOptionsFromEnvironment(environment, { tenantScoped: false })).toThrow(
		'TENANCY_DRIVER',
	);
	expect(() =>
		createApplicationServices(environment, unavailable, '.', { config: {} as never }),
	).toThrow('TENANCY_DRIVER');
});

test('none and RLS retain their mode, cache partition and explicit operations contracts', () => {
	expect(readTenancyDriver({})).toBe('rls');
	for (const tenancy of ['none', 'rls'] as const) {
		const environment = { TENANCY_DRIVER: tenancy };

		expect(readTenancyDriver(environment)).toBe(tenancy);
		expect(isTenancyEnabled(environment)).toBe(tenancy === 'rls');
		expect(isRlsTenancy(environment)).toBe(tenancy === 'rls');
		expect(cacheStoreOptionsFromEnvironment(environment).tenantScoped).toBe(tenancy === 'rls');
		const app = defineApp({
			root: '.',
			database: () => ({ driver: 'pgsql', url: 'postgres://app@localhost/test' }),
			models: [],
			migrate: async () => {},
			outbox: { listeners: [] },
			tenancy,
			frontend: 'api',
			auth: {
				token: createServiceToken<ApplicationAuthServices>('tenancy.auth'),
				create: () => {
					throw new Error('Configuration inspection must not create auth.');
				},
			},
		});

		expect(typeof app.bootstrapApp).toBe('function');
		expect(
			createSqlOutboxBindings({
				invoke: unavailable,
				connection: 'test',
				tenancy,
				listeners: [],
				...(tenancy === 'rls'
					? { operations: { connection: 'operations', invoke: unavailable } }
					: {}),
			}).services,
		).toHaveLength(1);
	}

	const main = { driver: 'pgsql' as const, url: 'postgres://app@localhost/test' };

	expect(resolveOperationsDatabase({}, main, 'none')).toBeUndefined();
	expect(() => resolveOperationsDatabase({}, main, 'rls')).toThrow(
		'explicit OPERATIONS_DATABASE_URL',
	);
	expect(
		resolveOperationsDatabase(
			{ OPERATIONS_DATABASE_URL: 'postgres://operator@localhost/test' },
			main,
			'rls',
		)?.url,
	).toBe('postgres://operator@localhost/test');
});

test('HTTP none retains its default tenant while RLS selects and isolates the trusted tenant', () =>
	withIsolatedPostgres(async (database) => {
		const admin = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await admin.unsafe(
				'CREATE TABLE plain_notes (id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL)',
			);
			await admin.unsafe(
				'CREATE TABLE private_notes (id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL)',
			);
			await admin.unsafe('INSERT INTO plain_notes VALUES (1, 1), (2, 2)');
			await admin.unsafe('INSERT INTO private_notes VALUES (1, 1), (2, 2)');
			await admin.unsafe(generatedRlsBootstrapSql(['private_notes']));
			await ensurePostgresAppRole(admin, { database: database.name });
			const url = new URL(database.url);

			url.username = 'strata_app';
			url.password = POSTGRES_APP_ROLE_PASSWORD;
			const fixture = await createNativePersistenceApplication({
				default: 'test',
				connections: { test: { driver: 'pgsql', url: url.href } },
			});

			try {
				const invoke = createPersistenceInvocation(fixture.application, 'test');

				for (const tenancy of ['none', 'rls'] as const) {
					const http = createHttpPersistence(invoke, {
						tenancy,
						production: false,
						allowTenantDevHeaders: true,
						metadata: () => ({
							authenticate: async () => ({
								status: 'absent' as const,
								user: null,
								credentialSource: null,
							}),
							memberships: async () => [],
							userTenantId: async () => 1,
							tenant: async (id) => ({ id, slug: `tenant-${id}` }),
						}),
					});

					const response = await http(
						new Request('http://localhost/notes', { headers: { 'x-tenant-id': '2' } }),
						async (_request, ports) => {
							const notes = await ports.database.execute({
								text:
									tenancy === 'rls'
										? 'SELECT id, tenant_id FROM private_notes ORDER BY id'
										: 'SELECT id, tenant_id FROM plain_notes ORDER BY id',
								params: [],
							});

							const [setting] = await ports.database.execute({
								text: "SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant",
								params: [],
							});

							return Response.json({ tenant: currentTenantId(), notes, setting });
						},
					);

					expect(await response.json()).toEqual(
						tenancy === 'rls'
							? {
									tenant: 2,
									notes: [{ id: 2, tenant_id: 2 }],
									setting: { tenant: '2' },
								}
							: {
									tenant: 1,
									notes: [
										{ id: 1, tenant_id: 1 },
										{ id: 2, tenant_id: 2 },
									],
									setting: { tenant: null },
								},
					);
				}

				await fixture.run(async (selected) => {
					expect(
						await selected.execute({
							text: 'SELECT id FROM private_notes',
							params: [],
						}),
					).toEqual([]);
				});
			} finally {
				await fixture.close();
			}
		} finally {
			await admin.close();
		}
	}, 'tenancy_modes'));
