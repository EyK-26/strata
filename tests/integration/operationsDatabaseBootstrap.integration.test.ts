import { expect, spyOn, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type ApplicationAuthServices, defineApp } from '@getstrata/bootstrap/application';
import { routeHandler } from '@getstrata/bootstrap/testing';
import type { Application } from '@getstrata/core/contracts/application';
import type { SelectedSession } from '@getstrata/core/contracts/persistence';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { grantPostgresAppRolePrivileges } from '@getstrata/core/tenant/enableTenantRls';
import type { PublicTenancyOptions } from '@getstrata/core/tenant/publicTenantHost';
import { SQL } from 'bun';

import { createGuestServices, defineAuth } from '../../src/bootstrap/auth/accounts';
import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { quoteSqlIdentifier, quoteSqlLiteral } from '../../src/core/tenant/postgresAppRole';
import { waitForHealthStatus } from '../helpers/healthProbeExpiry';
import { createIsolatedPostgres } from '../helpers/isolatedPostgres';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

async function identity(database: SelectedSession) {
	const [row] = await database.execute<{ role: string; read_only: string }>({
		text: "SELECT current_user AS role,current_setting('transaction_read_only') AS read_only",
		params: [],
	});

	ok(row);

	return row;
}

test(
	'active workspace selection requires operations status access at startup and readiness',
	() =>
		withPostgresProvisioningFixture(async (fixture) => {
			const root = await mkdtemp(join(tmpdir(), 'strata-operations-readiness-'));

			const operationsRole = fixture.ownerRole.replace('strata_perm_owner_', 'strata_tenant_ops_');

			const quotedOperations = quoteSqlIdentifier(operationsRole);

			const owners: Application[] = [];

			try {
				await fixture.admin
					.unsafe(`CREATE ROLE ${quotedOperations} LOGIN PASSWORD ${quoteSqlLiteral(fixture.password)}
				NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS`);
				fixture.ownRole(operationsRole);
				await fixture.admin
					.unsafe(`CREATE TABLE public.tenant (id int PRIMARY KEY, slug text, status text);
				INSERT INTO public.tenant VALUES (1, 'fixture', 'active'), (2, 'closed', 'suspended');
				GRANT USAGE ON SCHEMA public TO ${quotedOperations};
				GRANT SELECT (id, slug) ON public.tenant TO ${quotedOperations}`);
				await grantPostgresAppRolePrivileges(fixture.admin, {
					database: fixture.databases[0],
					role: fixture.runtimeRole,
					rls: true,
				});

				const runtimeUrl = fixture.connectionUrl(fixture.runtimeRole);

				const hosts = new Map([
					['active.example.test', 1],
					['closed.example.test', 2],
				]);

				const open = (activeTenantsOnly: boolean) =>
					defineApp({
						root,
						frontend: 'api',
						tenancy: 'rls',
						activeTenantsOnly,
						models: [],
						database: () => ({ url: runtimeUrl }),
						outbox: { listeners: [] },
						publicTenancy: {
							resolveTenantId: async (host) => hosts.get(host) ?? null,
						},
						routes: (dependencies) => ({
							'/workspace': createHttpKernel(dependencies).route(
								async (_request, { established }) => Response.json(established.tenant),
								{ auth: 'public-read', allowAnonymous: true },
							),
						}),
						auth: {
							token: createServiceToken<ApplicationAuthServices>('operations.readiness.auth'),
							create: (options) =>
								createGuestServices(options, {
									...defineAuth({ guards: [] }),
									serverViews: false,
									tenantTable: true,
								}),
						},
					}).createAppServer({
						migrate: false,
						environment: {
							APP_ENV: 'test',
							APP_URL: 'http://localhost',
							DATABASE_URL: runtimeUrl,
							OPERATIONS_DATABASE_URL: fixture.connectionUrl(operationsRole),
							CACHE_DRIVER: 'array',
							QUEUE_DRIVER: 'sync',
							MAIL_DRIVER: 'log',
							OTEL_SDK_DISABLED: 'true',
							SESSION_SECRET: 'operations-fixture-session-secret-of-sufficient-length',
							SIGNED_URL_SECRET: 'operations-fixture-signing-secret-of-sufficient-length',
						},
						server: { port: 0, native: { hostname: '127.0.0.1' } },
						onConstructed: (application) => {
							owners.push(application);
						},
					});

				const workspace = (origin: URL, host: string) =>
					fetch(new URL('/workspace', origin), { headers: { host } });

				// Id and slug alone suffice for applications that do not use the active-only resolver.
				const compatible = await open(false);

				await (await waitForHealthStatus(new URL('/health', compatible.server.url), 200)).text();
				expect(
					await (await workspace(compatible.server.url, 'closed.example.test')).json(),
				).toEqual({ id: 2, slug: 'closed' });
				expect((await compatible.application.stop()).successful).toBe(true);

				await expect(open(true)).rejects.toThrow(
					'the login cannot read public.tenant (ERR_POSTGRES_SERVER_ERROR, SQLSTATE 42501)',
				);
				expect(owners).toHaveLength(1);

				await fixture.admin.unsafe(`GRANT SELECT (status) ON public.tenant TO ${quotedOperations}`);
				const active = await open(true);

				await (await waitForHealthStatus(new URL('/health', active.server.url), 200)).text();
				expect(await (await workspace(active.server.url, 'active.example.test')).json()).toEqual({
					id: 1,
					slug: 'fixture',
				});
				const suspended = await workspace(active.server.url, 'closed.example.test');

				expect(suspended.status).toBe(403);
				await suspended.text();
				await fixture.admin.unsafe(
					`REVOKE SELECT (status) ON public.tenant FROM ${quotedOperations}`,
				);
				expect(
					await (await waitForHealthStatus(new URL('/health', active.server.url), 503)).text(),
				).toBe('degraded');
				const ready = await fetch(new URL('/ready', active.server.url));

				expect(ready.status).toBe(503);
				await ready.text();
				const live = await fetch(new URL('/live', active.server.url));

				expect(live.status).toBe(200);
				expect(await live.text()).toBe('ok');
			} finally {
				await Promise.all(owners.map((owner) => owner.stop()));
				await rm(root, { force: true, recursive: true });
			}
		}),
	10_000,
);

test('bootstrap isolates operations tenancy, audit and metrics from the tenant application login', async () => {
	const migrationUrl = process.env.MIGRATION_DATABASE_URL;

	ok(migrationUrl, 'A PostgreSQL administrator is required for isolated login fixtures');
	const database = await createIsolatedPostgres('operations_boot');

	const root = await mkdtemp(join(tmpdir(), 'strata-operations-'));

	const control = new SQL({ ...postgresUrlOptions(migrationUrl), max: 1 });

	const admin = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

	const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 20);

	const mainRole = `ops_main_${suffix}`;

	const operationsRole = `ops_global_${suffix}`;

	const roles: string[] = [];

	let owner: Application | undefined;

	let publicTenancy: PublicTenancyOptions | undefined;

	const observations: Array<{ role: string; read_only: string }> = [];

	const cleanupErrors: unknown[] = [];

	const fetchSpy = spyOn(globalThis, 'fetch');

	try {
		const urls = new Map<string, string>();

		for (const [role, bypass] of [
			[mainRole, false],
			[operationsRole, true],
		] as const) {
			const password = crypto.randomUUID().replaceAll('-', '');

			await control.unsafe(
				`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT ${bypass ? 'BYPASSRLS' : 'NOBYPASSRLS'}`,
			);
			roles.push(role);
			const url = new URL(database.url);

			url.username = role;
			url.password = password;
			urls.set(role, url.href);
			await admin.unsafe(`GRANT CONNECT ON DATABASE ${database.name} TO ${role}`);
			await admin.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
		}

		const mainUrl = urls.get(mainRole);

		const operationsUrl = urls.get(operationsRole);

		ok(mainUrl);
		ok(operationsUrl);
		const attributes = await admin.unsafe<
			Array<{
				rolname: string;
				rolcanlogin: boolean;
				rolsuper: boolean;
				rolbypassrls: boolean;
				rolcreatedb: boolean;
				rolcreaterole: boolean;
				memberships: number;
				owns_database: boolean;
			}>
		>(
			`SELECT r.rolname,r.rolcanlogin,r.rolsuper,r.rolbypassrls,r.rolcreatedb,r.rolcreaterole,
			 (SELECT count(*)::int FROM pg_auth_members m WHERE m.member=r.oid) AS memberships,
			 EXISTS(SELECT 1 FROM pg_database d WHERE d.datdba=r.oid) AS owns_database
			 FROM pg_roles r WHERE r.rolname IN ($1,$2) ORDER BY r.rolname`,
			[mainRole, operationsRole],
		);

		expect(attributes).toHaveLength(2);
		for (const role of attributes) {
			expect(role).toEqual({
				rolname: role.rolname,
				rolcanlogin: true,
				rolsuper: false,
				rolbypassrls: role.rolname === operationsRole,
				rolcreatedb: false,
				rolcreaterole: false,
				memberships: 0,
				owns_database: false,
			});
		}

		await admin.unsafe(
			'CREATE TABLE tenant_hosts(tenant_id INTEGER PRIMARY KEY,hostname TEXT NOT NULL)',
		);
		await admin.unsafe(
			"INSERT INTO tenant_hosts VALUES (1,'one.example.test'),(2,'two.example.test')",
		);
		await admin.unsafe(`CREATE TABLE audit_log(
			id BIGSERIAL PRIMARY KEY,user_id BIGINT,action TEXT,subject_type TEXT,subject_id BIGINT,
			payload JSONB,tenant_id INTEGER,created_at TIMESTAMPTZ DEFAULT NOW(),
			exported_at TIMESTAMPTZ,exported_by TEXT,trace_id TEXT,ip_address TEXT,
			user_agent TEXT,checksum TEXT)`);
		await admin.unsafe(
			"INSERT INTO audit_log(action,subject_type,payload,tenant_id) VALUES ('fixture.one','task','{}',1),('fixture.two','task','{}',2)",
		);
		for (const table of ['tenant_hosts', 'audit_log']) {
			await admin.unsafe(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
			await admin.unsafe(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
			await admin.unsafe(
				`CREATE POLICY tenant_only ON ${table} USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::bigint)`,
			);
			await admin.unsafe(`GRANT SELECT ON ${table} TO ${mainRole},${operationsRole}`);
		}

		await admin.unsafe(
			'CREATE FUNCTION stamp_export_role() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.exported_by=current_user; RETURN NEW; END $$',
		);
		await admin.unsafe(
			'CREATE TRIGGER stamp_export_role BEFORE UPDATE OF exported_at ON audit_log FOR EACH ROW EXECUTE FUNCTION stamp_export_role()',
		);
		await admin.unsafe(`GRANT UPDATE ON audit_log TO ${operationsRole}`);
		await admin.unsafe('CREATE TABLE failed_job(id BIGINT PRIMARY KEY)');
		await admin.unsafe('INSERT INTO failed_job VALUES (1),(2)');
		await admin.unsafe(`GRANT SELECT ON failed_job TO ${operationsRole}`);

		const application = defineApp({
			root,
			frontend: 'api',
			tenancy: 'rls',
			models: [],
			repositories: [],
			database: (environment) => {
				ok(environment.APP_DATABASE_URL);

				return { url: environment.APP_DATABASE_URL, max: 2 };
			},
			migrate: async () => {
				throw new Error('The fixture schema is prepared explicitly');
			},
			outbox: { listeners: [] },
			metrics: true,
			createPublicTenancy({ invoke }) {
				publicTenancy = {
					resolveTenantId: (hostname) =>
						invoke(
							{ kind: 'command', actor: { kind: 'system', policy: 'fixture.hostname' } },
							({ database }) =>
								database.transaction(async (selected) => {
									observations.push(await identity(selected));
									await selected.transaction(async (nested) => {
										expect((await identity(nested)).role).toBe(operationsRole);
									});
									const [row] = await selected.execute<{ tenant_id: number }>({
										text: 'SELECT tenant_id FROM tenant_hosts WHERE hostname=$1',
										params: [hostname],
									});

									return row?.tenant_id ?? null;
								}),
						),
				};

				return publicTenancy;
			},
			auth: {
				token: createServiceToken<ApplicationAuthServices>('operations.fixture.auth'),
				create: () => ({
					metadata: () => ({
						authenticate: async () =>
							({ status: 'absent', user: null, credentialSource: null }) as const,
						memberships: async () => [],
						userTenantId: async () => 1,
						tenant: async () => null,
					}),
					config: {
						signatureSecret: 'fixture-secret',
						sessionCookie: { cookieName: 'fixture_session', production: false },
						passwordConfirmation: {
							secret: 'fixture-secret',
							cookieName: 'fixture_confirm',
							ttlSeconds: 60,
						},
					},
				}),
			},
		});

		let exports = 0;

		fetchSpy.mockImplementation(
			Object.assign(
				async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
					exports++;
					expect(init?.method).toBe('POST');
					expect(JSON.parse(String(init?.body))).toMatchObject({
						events: [
							{ action: 'fixture.one', tenant_id: 1 },
							{ action: 'fixture.two', tenant_id: 2 },
						],
					});
					const [active] = await admin.unsafe(
						'SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=$1 AND xact_start IS NOT NULL',
						[operationsRole],
					);

					expect(active?.count).toBe(0);

					return new Response('accepted');
				},
				{ preconnect: fetch.preconnect },
			),
		);

		const environment = {
			APP_ENV: 'test',
			APP_URL: 'http://operations.example.test',
			DATABASE_URL: mainUrl,
			APP_DATABASE_URL: mainUrl,
			OPERATIONS_DATABASE_URL: operationsUrl,
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			MAIL_DRIVER: 'log',
			OTEL_SDK_DISABLED: 'true',
			SESSION_SECRET: 'operations-fixture-session-secret-of-sufficient-length',
			SIGNED_URL_SECRET: 'operations-fixture-signing-secret-of-sufficient-length',
			SIEM_EXPORT_URL: 'https://1.1.1.1/ingest',
		};

		let rejectedConstructed = false;

		await expect(
			application.createApp({
				environment: { ...environment, OPERATIONS_DATABASE_URL: database.url },
				onConstructed() {
					rejectedConstructed = true;
				},
			}),
		).rejects.toThrow('validation failed');
		expect(rejectedConstructed).toBe(false);

		const boot = await application.createApp({
			environment,
			runtimeMetrics: { failedJobs: {} },
			onConstructed(application) {
				owner = application;
			},
		});

		const checkMain = () =>
			boot.invoke(
				{
					kind: 'command',
					actor: { kind: 'system', policy: 'fixture.main' },
					tenant: { id: 1 },
				},
				async ({ database, policy }) => {
					expect(await identity(database)).toEqual({ role: mainRole, read_only: 'off' });
					await expect(
						Promise.resolve().then(() =>
							database.connection('operations').execute({ text: 'SELECT 1', params: [] }),
						),
					).rejects.toThrow();
					await expect(
						database.execute({ text: 'SELECT id FROM failed_job', params: [] }),
					).rejects.toThrow();
					await policy.run(database, { kind: 'tenant', tenantId: 1 }, async (selected) => {
						const rows = await selected.execute<{ tenant_id: number }>({
							text: 'SELECT tenant_id FROM tenant_hosts ORDER BY tenant_id',
							params: [],
						});

						expect(rows).toEqual([{ tenant_id: 1 }]);
					});
				},
			);

		await checkMain();
		ok(publicTenancy);
		for (const host of ['one.example.test', 'two.example.test', 'missing.example.test']) {
			for (let attempt = 0; attempt < 2; attempt++) {
				expect(await publicTenancy.resolveTenantId(host)).toBe(
					host.startsWith('one') ? 1 : host.startsWith('two') ? 2 : null,
				);
			}
		}

		expect(observations).toHaveLength(6);
		expect(
			observations.every((row) => row.role === operationsRole && row.read_only === 'off'),
		).toBe(true);

		for (let attempt = 0; attempt < 2; attempt++) {
			const response = await routeHandler(
				boot.routes,
				'/metrics',
			)(new Request('http://operations.example.test/metrics'));

			expect(response.status).toBe(200);
			const body = await response.text();

			expect(body).toContain('strata_queue_failed_job_collector_success 1');
			expect(body).toContain('strata_queue_failed_jobs_sample 2');
		}

		expect(await boot.auditExport()).toBe(2);
		expect(await boot.auditExport()).toBe(0);
		expect(exports).toBe(1);
		expect(await admin.unsafe('SELECT exported_by FROM audit_log ORDER BY id')).toEqual([
			{ exported_by: operationsRole },
			{ exported_by: operationsRole },
		]);
		await checkMain();
		expect(await publicTenancy.resolveTenantId('two.example.test')).toBe(2);
		expect(observations.at(-1)).toEqual({ role: operationsRole, read_only: 'off' });
		expect((await boot.application.stop()).successful).toBe(true);
		await expect(publicTenancy.resolveTenantId('one.example.test')).rejects.toThrow(
			'APPLICATION_NOT_READY',
		);
		let remainingConnections = 1;

		for (let attempt = 0; attempt < 100; attempt++) {
			const [connections] = await admin.unsafe(
				'SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename IN ($1,$2)',
				[mainRole, operationsRole],
			);

			remainingConnections = Number(connections?.count);

			if (remainingConnections === 0) {
				break;
			}

			await Bun.sleep(10);
		}

		expect(remainingConnections).toBe(0);
	} catch (error) {
		cleanupErrors.push(error);
	} finally {
		fetchSpy.mockRestore();

		for (const cleanup of [
			() => owner?.stop(),
			() => admin.close(),
			() => database.drop(),
			...roles.map((role) => () => control.unsafe(`DROP ROLE ${role}`)),
			() => control.close(),
			() => rm(root, { recursive: true, force: true }),
		]) {
			try {
				await cleanup();
			} catch (error) {
				cleanupErrors.push(error);
			}
		}
	}

	if (cleanupErrors.length) {
		throw new AggregateError(cleanupErrors, 'Operations fixture failed');
	}
});
