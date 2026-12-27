import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import type { PersistenceInvocation } from '#core/contracts/persistence';
import { createServiceToken } from '#core/contracts/token';
import { createSqlOutboxBindings } from '#core/events/outbox/index';
import { generatedRlsBootstrapSql, POSTGRES_APP_ROLE_PASSWORD } from '#core/tenant/enableTenantRls';
import { isRlsTenancy, isTenancyEnabled, readTenancyDriver } from '#core/tenant/tenancyConfig';
import { currentTenantId } from '#core/tenant/tenantContext';

import {
	type ApplicationAuthServices,
	composeDefinition,
} from '../../src/bootstrap/application/compose';
import { createApplicationServices } from '../../src/bootstrap/application/services';
import { cacheStoreOptionsFromEnvironment } from '../../src/bootstrap/cacheStoreOptions';
import { createHttpPersistence } from '../../src/bootstrap/httpPersistence';
import { resolveOperationsDatabase } from '../../src/bootstrap/operationsDatabase';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { SqlOutbox } from '../../src/core/events/outbox/sqlOutbox';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';
import { openingRoute } from '../helpers/openingRoute';
import { ensurePostgresAppRole } from '../helpers/postgresAppRole';

const unavailable: PersistenceInvocation = async () => {
	throw new Error('Rejected configuration must not invoke persistence.');
};

test('an unknown tenancy is rejected at environment and programmatic entry points', () => {
	const environment = { TENANCY_DRIVER: 'shared' };

	for (const read of [readTenancyDriver, isTenancyEnabled, isRlsTenancy]) {
		expect(() => read(environment)).toThrow('TENANCY_DRIVER must be one of rls, none');
	}

	expect(() => composeDefinition({ tenancy: 'shared' } as never)).toThrow(
		'tenancy must be none or rls',
	);
	expect(() => createHttpPersistence(unavailable, { tenancy: 'shared' } as never)).toThrow(
		'tenancy must be none or rls',
	);
	expect(() =>
		resolveOperationsDatabase({}, { url: 'postgres://app@localhost/test' }, 'shared' as never),
	).toThrow('tenancy must be none or rls');
	expect(() =>
		createSqlOutboxBindings({
			invoke: unavailable,
			connection: 'test',
			tenancy: 'shared' as never,
			listeners: [],
		}),
	).toThrow('Explicit outbox owner, connection and tenancy');
	expect(() => new SqlOutbox({ tenancy: 'shared' } as never)).toThrow(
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
		const app = composeDefinition({
			root: '.',
			database: () => ({ url: 'postgres://app@localhost/test' }),
			migrate: async () => {},
			tenancy,
			frontend: 'api',
			auth: {
				token: createServiceToken<ApplicationAuthServices>('tenancy.auth'),
				create: () => {
					throw new Error('Configuration inspection must not create auth.');
				},
			},
		});

		expect(typeof app.boot).toBe('function');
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

	const main = { url: 'postgres://app@localhost/test' };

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
				connections: { test: { url: url.href } },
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
							workspaceAbilities: () => [],
							tenant: async (id) => ({ id, slug: `tenant-${id}` }),
						}),
					});

					const response = await http(
						new Request('http://localhost/notes', { headers: { 'x-tenant-id': '2' } }),
						openingRoute(async (_request, ports) => {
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
						}),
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
