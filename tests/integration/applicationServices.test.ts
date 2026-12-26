import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runWithEstablishedAuth } from '#core/auth/authReader';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import {
	CACHE_TOKEN,
	CORE_PUBLIC_TENANCY_TOKEN,
	EVENTS_TOKEN,
	QUEUE_TOKEN,
	STORAGE_TOKEN,
} from '#core/contracts/serviceTokens';
import { createServiceToken, serviceTokenName } from '#core/contracts/token';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { Job } from '#core/queue/index';
import { QUEUE_JOB_REGISTRY_TOKEN } from '#core/queue/jobRegistry';
import { createApplication, defineProvider } from '#core/runtime/application';
import { runWithTenant } from '#core/tenant/tenantContext';
import { CORE_VIEW_TOKEN } from '#core/view/tokens';

import type { AssemblyContext } from '../../src/bootstrap/application/assembly';
import type {
	AppDefinition,
	ApplicationAuthServices,
} from '../../src/bootstrap/application/compose';
import { loadApplicationConfig } from '../../src/bootstrap/application/config';
import {
	APPLICATION_AUDIT_EXPORT,
	APPLICATION_QUEUE,
	APPLICATION_QUEUE_SERVICES,
	APPLICATION_WEBHOOKS,
	createApplicationConfigProvider,
	createApplicationProviders,
	createApplicationServices,
} from '../../src/bootstrap/application/services';
import { BILLING_TOKEN } from '../../src/bootstrap/applicationTokens';
import { cacheStoreOptionsFromEnvironment } from '../../src/bootstrap/cacheStoreOptions';
import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { ServiceContainer } from '../../src/core/contracts/container';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';
import { pageRoot } from '../helpers/pageRoot';
import { providerContext as adapterContext } from '../helpers/providerContext';
import { createQueuePersistenceFixture } from '../helpers/queuePersistence';

const unusedInvoke: PersistenceInvocation = async () => {
	throw new Error('No persistence work expected.');
};

for (const storagePath of [undefined, 'files', 'absolute'] as const) {
	test(`application local storage anchors ${storagePath ?? 'default'} paths to the selected root`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-service-path-'));

		const other = await mkdtemp(join(tmpdir(), 'strata-storage-absolute-'));

		const env: Record<string, string | undefined> = {
			QUEUE_DRIVER: 'sync',
			CACHE_DRIVER: 'array',
			...(storagePath ? { STORAGE_PATH: storagePath === 'absolute' ? other : storagePath } : {}),
		};

		const services = createApplicationServices(env, unusedInvoke, root);

		env.STORAGE_PATH = 'changed-after-assembly';
		const app = createApplication({
			services,
			providers: [
				defineProvider({
					name: 'fixture.storage',
					async setup(scope) {
						await scope.resolve(STORAGE_TOKEN).put('example.txt', 'owned');
					},
				}),
			],
		});

		try {
			await app.start();
			const directory = storagePath === 'absolute' ? other : join(root, storagePath ?? 'storage');

			expect(await readFile(join(directory, 'example.txt'), 'utf8')).toBe('owned');
		} finally {
			expect((await app.stop()).successful).toBe(true);
			await Promise.all([
				rm(root, { recursive: true, force: true }),
				rm(other, { recursive: true, force: true }),
			]);
		}
	});
}

test('application dispatch facade keeps captured retries and remains closed after owner shutdown', async () => {
	const fixture = await createQueuePersistenceFixture();

	const root = await mkdtemp(join(tmpdir(), 'strata-queue-services-'));

	const env: Record<string, string | undefined> = {
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		QUEUE_MAX_ATTEMPTS: '3',
		QUEUE_BACKOFF_MS: '0',
	};

	const services = createApplicationServices(
		env,
		createPersistenceInvocation(fixture.application, 'test'),
		root,
	);

	env.QUEUE_MAX_ATTEMPTS = '1';
	env.QUEUE_DRIVER = 'unsupported';
	let attempts = 0;

	class Retry extends Job {
		static override readonly jobName = 'fixture.application.retry';
		async handle() {
			if (++attempts < 3) {
				throw new Error('transient');
			}
		}
	}

	let dispatch: (() => Promise<void>) | undefined;

	const app = createApplication({
		services,
		providers: [
			defineProvider({
				name: 'fixture.queue',
				setup(scope) {
					scope.resolve(QUEUE_JOB_REGISTRY_TOKEN).register(Retry.jobName, () => new Retry());
					const consumer = scope.resolve(QUEUE_TOKEN);

					expect(Object.keys(consumer)).toEqual(['dispatch']);
					expect(Object.isFrozen(consumer)).toBe(true);
					dispatch = () => consumer.dispatch(new Retry(), {});
				},
			}),
		],
	});

	try {
		await app.start();

		if (!dispatch) {
			throw new Error('Dispatch capability was not assembled.');
		}

		await dispatch();
		expect(attempts).toBe(3);
		expect((await app.stop()).successful).toBe(true);
		await expect(dispatch()).rejects.toThrow('closed');
		expect(attempts).toBe(3);
	} finally {
		await app.stop();
		expect((await fixture.application.stop()).successful).toBe(true);
		await rm(root, { recursive: true, force: true });
	}
});

const auth: ApplicationAuthServices = {
	metadata() {
		throw new Error('No HTTP work expected.');
	},
	config: {
		signatureSecret: 'fixture-signature-secret',
		sessionCookie: { cookieName: 'fixture_session', production: false },
		passwordConfirmation: {
			secret: 'fixture-password-secret',
			cookieName: 'fixture_password',
			ttlSeconds: 60,
		},
	},
};

/** Pages that show nothing, in a layout that reports what every request is given. */
const LAYOUT_PAGES = {
	'pages/probe.tsx': 'export default function Probe() { return null; }\n',
	'pages/user.tsx': 'export default function User() { return null; }\n',
	'layout.tsx': `export default function Layout({ currentUser, appName, oidcLogin }: any) {
	const data = JSON.stringify({ user: currentUser, app: appName, oidc: oidcLogin });
	return <script type="application/json" dangerouslySetInnerHTML={{ __html: data }} />;
}
`,
};

const layoutData = (html: string) =>
	JSON.parse(/<script type="application\/json">(.*?)<\/script>/.exec(html)?.[1] ?? '');

function definition(root: string): AppDefinition<ApplicationAuthServices> {
	return {
		root,
		database: () => UNOPENED_POSTGRES,
		auth: { create: () => auth, token: createServiceToken('fixture.auth.services') },

		async migrate() {},
		routes: () => ({}),
		tenancy: 'none',
		frontend: 'api',
	};
}

test('application providers use captured frontend, config and dispatch capabilities', async () => {
	const root = await pageRoot(LAYOUT_PAGES);

	const env: Record<string, string | undefined> = {
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		FRONTEND_MODE: 'react',
		APP_NAME: 'Captured',
		SESSION_SECRET: 'fixture-secret-012345678901234567890123456789',
	};

	const appConfig = {
		port: 1234,
		appUrl: 'https://fixture.example',
		databaseUrl: 'postgres://captured/app',
		shutdownTimeoutMs: 30000,
		logLevel: 'info' as const,
	};

	const handle = adapterContext([], {
		connection: 'main',
		definition: { providers: [], services: createApplicationServices(env, unusedInvoke, root) },
		providersFromScope(scope) {
			const providers = createApplicationProviders({
				definition: definition(root),
				root,
				serving: false,
				env,
				auth,
				cache: scope.resolve(CACHE_TOKEN),
				queue: scope.resolve(APPLICATION_QUEUE).capabilities,
				queueServices: scope.resolve(APPLICATION_QUEUE_SERVICES),
				events: scope.resolve(EVENTS_TOKEN),
				billing: scope.resolve(BILLING_TOKEN),
				webhooks: scope.resolve(APPLICATION_WEBHOOKS),
				storage: scope.resolve(STORAGE_TOKEN),
				registry: scope.resolve(QUEUE_JOB_REGISTRY_TOKEN),
				appConfig,
			});

			env.FRONTEND_MODE = 'api';
			env.APP_NAME = 'Changed';
			appConfig.port = 9999;
			appConfig.appUrl = 'https://changed.example';

			return providers;
		},
	});

	try {
		const context = await handle.start();

		expect(context.container.resolve(APPLICATION_SETTINGS).appUrl).toBe('https://fixture.example');
		expect(context.container.has(CORE_VIEW_TOKEN)).toBe(true);
		expect(Object.keys(context.container.resolve(QUEUE_TOKEN))).toEqual(['dispatch']);
		const rendered = context.container.resolve(CORE_VIEW_TOKEN);

		expect(rendered).toBeDefined();
		const request = new Request('https://fixture.example/probe');

		const html = await runWithEstablishedAuth(
			request,
			{ user: null, credentialSource: 'guest' },
			() => rendered.render('probe', {}, { request }),
		);

		expect(layoutData(html).app).toBe('Captured');
	} finally {
		expect((await handle.application.stop()).successful).toBe(true);
		await rm(root, { recursive: true, force: true });
	}
});

test('sync queue resource drains admitted jobs before its application finishes shutdown', async () => {
	const fixture = await createQueuePersistenceFixture();

	const root = await mkdtemp(join(tmpdir(), 'strata-sync-services-'));

	let enter: () => void = () => {};

	let release: () => void = () => {};

	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});

	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});

	class Pending extends Job {
		static override readonly jobName = 'fixture.application.pending';
		async handle() {
			enter();
			await blocked;
		}
	}

	let dispatch: (() => Promise<void>) | undefined;

	const env = { CACHE_DRIVER: 'array', QUEUE_DRIVER: 'sync', QUEUE_MAX_ATTEMPTS: '1' };

	const services = createApplicationServices(
		env,
		createPersistenceInvocation(fixture.application, 'test'),
		root,
	);

	env.QUEUE_DRIVER = 'unsupported';
	const app = createApplication({
		services,
		providers: [
			defineProvider({
				name: 'fixture.sync.queue',
				setup(scope) {
					scope.resolve(QUEUE_JOB_REGISTRY_TOKEN).register(Pending.jobName, () => new Pending());
					const queue = scope.resolve(QUEUE_TOKEN);

					dispatch = () => queue.dispatch(new Pending(), {});
				},
			}),
		],
	});

	try {
		await app.start();

		if (!dispatch) {
			throw new Error('Dispatch capability was not assembled.');
		}

		const dispatched = dispatch();

		await entered;
		let stopped = false;

		const stopping = app.stop().then((result) => {
			stopped = true;

			return result;
		});

		await Promise.resolve();
		expect(stopped).toBe(false);
		release();
		await dispatched;
		expect((await stopping).successful).toBe(true);
		await expect(dispatch()).rejects.toThrow('closed');
	} finally {
		release();
		await app.stop();
		expect((await fixture.application.stop()).successful).toBe(true);
		await rm(root, { recursive: true, force: true });
	}
});

test('invalid queue configuration is rejected before any application resources open', () => {
	expect(() =>
		createApplicationServices({ QUEUE_DRIVER: 'unknown' }, unusedInvoke, '/tmp'),
	).toThrow('QUEUE_DRIVER="unknown": expected one of sync, redis');
});

test('application config validates the observer budget independently of the shutdown budget', () => {
	const env = {
		DATABASE_URL: 'postgres://fixture/app',
		SHUTDOWN_TIMEOUT_MS: '987',
	};

	expect(loadApplicationConfig(env)).toMatchObject({
		shutdownTimeoutMs: 987,
		postCommitTimeoutMs: 30_000,
	});
	expect(loadApplicationConfig({ ...env, POST_COMMIT_TIMEOUT_MS: '777' })).toMatchObject({
		shutdownTimeoutMs: 987,
		postCommitTimeoutMs: 777,
	});
	expect(() => loadApplicationConfig({ ...env, POST_COMMIT_TIMEOUT_MS: '0' })).toThrow(
		'POST_COMMIT_TIMEOUT_MS',
	);
});

test('application config reads the supervising CLI process from the boot environment', () => {
	const env = { DATABASE_URL: 'postgres://fixture/app' };

	expect(loadApplicationConfig(env)).not.toHaveProperty('supervisorPid');
	expect(loadApplicationConfig({ ...env, STRATA_SUPERVISOR_PID: '4242' }).supervisorPid).toBe(4242);
	for (const value of ['0', 'abc', '1.5']) {
		expect(() => loadApplicationConfig({ ...env, STRATA_SUPERVISOR_PID: value })).toThrow(
			'STRATA_SUPERVISOR_PID',
		);
	}
});

for (const appUrl of [
	'ftp://fixture.example',
	'https://user:password@fixture.example',
	'not a URL',
]) {
	test(`application config rejects unsafe APP_URL ${appUrl}`, () => {
		expect(() =>
			loadApplicationConfig({ DATABASE_URL: 'postgres://fixture/app', APP_URL: appUrl }),
		).toThrow();
	});
}

function providerContext(): AssemblyContext {
	const container = new ServiceContainer();

	return {
		container,
		dependencies: { container, invoke: unusedInvoke },
		invoke: unusedInvoke,
		onCleanup() {},
	};
}

test('production config snapshots normalized public host and explicitly configured CSRF target', async () => {
	const env = { APP_ENV: 'production', CSRF_TARGET_ORIGIN: 'https://captured.example' };

	const config = {
		port: 8080,
		appUrl: 'https://Fixture.Example:8443',
		databaseUrl: 'postgres://captured/app',
		shutdownTimeoutMs: 30000,
		logLevel: 'info' as const,
	};

	const provider = createApplicationConfigProvider(config, env);

	env.CSRF_TARGET_ORIGIN = 'https://changed.example';
	config.appUrl = 'https://changed.example';
	const context = providerContext();

	await provider.register?.(context);
	const tenancy = context.container.resolve(CORE_PUBLIC_TENANCY_TOKEN);

	expect(await tenancy.resolveTenantId('fixture.example')).toBe(1);
	expect(await tenancy.resolveTenantId('changed.example')).toBeNull();
	expect(context.container.resolve(APPLICATION_SETTINGS)).toMatchObject({
		csrfTargetOrigin: 'https://captured.example',
		appUrl: 'https://Fixture.Example:8443',
	});
});

test('production config refuses malformed public tenant hosts', async () => {
	const provider = createApplicationConfigProvider(
		{
			port: 8080,
			appUrl: 'https://bad_host.example',
			databaseUrl: 'postgres://fixture/app',
			shutdownTimeoutMs: 30000,
			logLevel: 'info' as const,
		},
		{ APP_ENV: 'production' },
	);

	await expect(
		Promise.resolve().then(() => provider.register?.(providerContext())),
	).rejects.toThrow('Invalid tenant hostname');
});

for (const tenancy of ['none', 'rls'] as const) {
	test(`application audit exporter owns SQL and enforces ${tenancy} policy on PostgreSQL`, async () => {
		const fixture = await createQueuePersistenceFixture();

		const root = await mkdtemp(join(tmpdir(), 'strata-audit-services-'));

		await fixture.run((db) =>
			db.execute({
				text: `CREATE TABLE audit_log(id BIGSERIAL PRIMARY KEY,user_id BIGINT,action TEXT NOT NULL,subject_type TEXT NOT NULL,subject_id BIGINT,payload JSONB NOT NULL DEFAULT '{}',ip_address TEXT,user_agent TEXT,checksum TEXT,tenant_id BIGINT,trace_id TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),exported_at TIMESTAMPTZ)`,
				params: [],
			}),
		);
		await fixture.run((db) =>
			db.execute({
				text: `INSERT INTO audit_log(id,action,subject_type,payload,created_at) VALUES(1,'created','note','{}','2026-01-01T00:00:00Z')`,
				params: [],
			}),
		);
		const originalFetch = globalThis.fetch;

		const outgoing: string[] = [];

		globalThis.fetch = (async (_input, init) => {
			outgoing.push(String(init?.body));

			return new Response(null, { status: 204 });
		}) as typeof fetch;

		let exportLogs: (() => Promise<number>) | undefined;

		const app = createApplication({
			services: createApplicationServices(
				{
					CACHE_DRIVER: 'array',
					QUEUE_DRIVER: 'sync',
					TENANCY_DRIVER: tenancy,
					TOKEN_HASH_PEPPER: 'fixture'.repeat(8),
					SIEM_EXPORT_URL: 'https://93.184.216.34/ingest',
				},
				createPersistenceInvocation(fixture.application, 'test'),
				root,
				tenancy === 'rls'
					? { operations: createPersistenceInvocation(fixture.application, 'test') }
					: {},
			),
			providers: [
				defineProvider({
					name: 'fixture.audit',
					setup(scope) {
						exportLogs = scope.resolve(APPLICATION_AUDIT_EXPORT);
					},
				}),
			],
		});

		try {
			await app.start();

			if (!exportLogs) {
				throw new Error('Audit exporter was not assembled.');
			}

			// RLS exports use the explicitly supplied operations invocation.
			expect(await exportLogs()).toBe(1);
			expect(await exportLogs()).toBe(0);
			expect(outgoing).toHaveLength(1);
			expect(JSON.parse(outgoing[0] ?? '{}').events[0].action).toBe('created');

			const [row] = await fixture.run((db) =>
				db.execute<{ exported: boolean }>({
					text: 'SELECT exported_at IS NOT NULL AS exported FROM audit_log WHERE id=1',
					params: [],
				}),
			);

			expect(row?.exported).toBe(true);
		} finally {
			globalThis.fetch = originalFetch;
			await app.stop();
			await fixture.application.stop();
			await rm(root, { recursive: true, force: true });
		}
	});
}

test('application view data renders established users and leaves provider selection to workspace login', async () => {
	const root = await pageRoot(LAYOUT_PAGES);

	const env: Record<string, string | undefined> = {
		DATABASE_URL: 'postgres://fixture/app',
		QUEUE_DRIVER: 'sync',
		CACHE_DRIVER: 'array',
		FRONTEND_MODE: 'react',
		APP_NAME: 'Captured app',
		OIDC_CLIENT_ID: 'fixture-client',
		OIDC_CLIENT_SECRET: 'fixture-client-secret',
		SESSION_SECRET: 'fixture-session-secret-01234567890123456789',
	};

	const handle = adapterContext([], {
		connection: 'main',
		definition: { providers: [], services: createApplicationServices(env, unusedInvoke, root) },
		providersFromScope(scope) {
			const providers = createApplicationProviders({
				definition: definition(root),
				root,
				serving: false,
				env,
				auth,
				cache: scope.resolve(CACHE_TOKEN),
				queue: scope.resolve(APPLICATION_QUEUE).capabilities,
				queueServices: scope.resolve(APPLICATION_QUEUE_SERVICES),
				events: scope.resolve(EVENTS_TOKEN),
				billing: scope.resolve(BILLING_TOKEN),
				webhooks: scope.resolve(APPLICATION_WEBHOOKS),
				storage: scope.resolve(STORAGE_TOKEN),
				registry: scope.resolve(QUEUE_JOB_REGISTRY_TOKEN),
			});

			env.OIDC_CLIENT_SECRET = '';
			env.APP_NAME = 'changed';

			return providers;
		},
	});

	try {
		const context = await handle.start();

		const engine = context.container.resolve(CORE_VIEW_TOKEN);

		const request = new Request('https://fixture.example/profile');

		for (const user of [
			null,
			{ id: '7', isActive: true, authVersion: 0 },
			{
				id: 9,
				name: 'Ada',
				email: 'ada@example.test',
				role: 'admin',
				isActive: true,
				authVersion: 0,
			},
		]) {
			// What a request sets for display once it has established who it is.
			const meta = { ipAddress: null, userAgent: null, request, presentation: { user } };

			const show = (shown: Request) =>
				runWithRequestMeta(meta, () =>
					runWithEstablishedAuth(
						shown,
						{ user, credentialSource: user ? 'session' : 'guest' },
						() => engine.render('user', {}, { request: shown }),
					),
				);

			const rendered = await show(request);

			// Another request than the one the display state belongs to shows nobody.
			expect(layoutData(await show(new Request(request.url))).user).toBeNull();

			const data = layoutData(rendered);

			expect(data.app).toBe('Captured app');
			// A global OIDC flag would advertise the provider on disallowed workspace hosts.
			expect(data).not.toHaveProperty('oidc');
			expect(data.user).toEqual(
				user
					? {
							id: Number(user.id),
							name: 'name' in user ? user.name : '',
							email: 'email' in user ? user.email : '',
							// A signed-in account that holds no role is shown with none.
							...('role' in user ? { role: user.role } : {}),
							abilities: [],
						}
					: null,
			);
		}
	} finally {
		await handle.application.stop();
		await rm(root, { recursive: true, force: true });
	}
});

for (const { name, env, options, partitioned } of [
	{ name: 'is partitioned by tenant by default', env: {}, options: {}, partitioned: true },
	{
		name: 'shares entries across tenants when opted out',
		env: {},
		options: { tenantScopedCache: false },
		partitioned: false,
	},
	{
		name: 'is one shared cache for a single-tenant application',
		env: { TENANCY_DRIVER: 'none' },
		options: {},
		partitioned: false,
	},
	{
		name: 'can still opt in to partitions for a single-tenant application',
		env: { TENANCY_DRIVER: 'none' },
		options: { tenantScopedCache: true },
		partitioned: true,
	},
] as const) {
	test(`application cache ${name}`, async () => {
		const services = createApplicationServices(
			{ QUEUE_DRIVER: 'sync', CACHE_DRIVER: 'array', ...env },
			unusedInvoke,
			tmpdir(),
			options,
		);

		const declaration = services.find(
			(service) =>
				service.kind === 'resource' && serviceTokenName(service.token) === 'application.cache',
		) as unknown as {
			create: () => {
				open: () => { value: import('#core/cache/repository').CacheRepository };
				close: (cache: unknown) => Promise<void>;
			};
		};

		const resource = declaration.create();

		const cache = resource.open().value;

		const one = { id: 1, slug: 'one' };

		try {
			await runWithTenant(one, () => cache.tags('orgs').remember('shared', async () => 'one'));

			expect(await runWithTenant({ id: 2, slug: 'two' }, () => cache.get('shared'))).toBe(
				partitioned ? undefined : 'one',
			);
			expect(await runWithTenant(one, () => cache.get('shared'))).toBe('one');

			if (!partitioned) {
				// A system write (outside any tenant) must invalidate what HTTP cached.
				await cache.tags('orgs').flush();
				expect(await runWithTenant(one, () => cache.get('shared'))).toBeUndefined();
			}
		} finally {
			await resource.close(cache);
		}
	});
}

test('an unknown cache driver is refused by name', () => {
	expect(() => cacheStoreOptionsFromEnvironment({ CACHE_DRIVER: 'invalid' })).toThrow(
		'CACHE_DRIVER',
	);
});
