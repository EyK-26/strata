/**
 * The startup and shutdown order of each boot mode, pinned so the mode profiles keep it: when
 * the schema is prepared, when providers register and boot, when transports open and close,
 * when services shut down, when the application turns
 * ready, and which fields each mode's result carries.
 */
import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HEALTH_PROBES_TOKEN } from '@getstrata/bootstrap/health';
import type { Application } from '@getstrata/core/contracts/application';
import { resourceService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { defineProvider } from '@getstrata/core/runtime/application';

import {
	type ApplicationAuthServices,
	type BootstrapOptions,
	type BootstrappedApp,
	composeDefinition,
} from '../../src/bootstrap/application/compose';
import { bootOnFreePort } from '../helpers/freePort';
import { redisReachable } from '../helpers/infrastructure';
import {
	createIsolatedPostgres,
	isolatedConnection,
	type IsolatedPostgres,
} from '../helpers/isolatedPostgres';

type Mode = NonNullable<BootstrapOptions['mode']>;

const roots: string[] = [];

const databases: IsolatedPostgres[] = [];

const owners: Application[] = [];

afterEach(async () => {
	for (const owner of owners.splice(0)) {
		await owner.stop({ reason: 'TEST_DONE' });
	}

	for (const database of databases.splice(0)) {
		await database.drop();
	}

	for (const root of roots.splice(0)) {
		await rm(root, { recursive: true, force: true });
	}
});

async function outboxTables(database: IsolatedPostgres) {
	const { withMigrationDatabase } = await import('../../src/bootstrap/databaseCommands');

	const { createOutboxMigration } = await import('../../src/core/events/outbox/migration');

	await withMigrationDatabase(
		isolatedConnection(database),
		(db) => createOutboxMigration('test', { rls: false }).up(db),
		{ environment: { MIGRATION_DATABASE_URL: database.url }, grantRuntimePrivileges: false },
	);
}

/** Whether anything accepts HTTP on `port`; a refused connection settles at once. */
function listening(port: number): Promise<boolean> {
	return fetch(`http://127.0.0.1:${port}/ready`).then(
		() => true,
		() => false,
	);
}

/** Two application services, the second built on the first, recording their whole lifetime. */
function resources(record: (name: string) => void, events: string[]) {
	const FIRST = createServiceToken<string>('probe.first');

	const SECOND = createServiceToken<string>('probe.second');

	const resource = (nth: string) => ({
		name: `probe.${nth}`,
		open: () => {
			record(`service.open.${nth}`);

			return { ok: true as const, value: nth };
		},
		stop: () => void events.push(`service.stop.${nth}`),
		drain: () => void events.push(`service.drain.${nth}`),
		flush: () => void events.push(`service.flush.${nth}`),
		close: () => void events.push(`service.close.${nth}`),
	});

	return [
		resourceService(SECOND, { dependencies: [FIRST], create: () => resource('second') }),
		resourceService(FIRST, { create: () => resource('first') }),
	];
}

/**
 * Boots `mode` with recording services, providers and a recording transport,
 * and returns the events in order. Each event carries the application phase and, once the
 * health probes exist, whether they report the application available.
 */
async function bootRecorded(mode: Mode, migrate = false) {
	const database = await createIsolatedPostgres('boot_mode_profiles');

	databases.push(database);
	await outboxTables(database);
	const root = await mkdtemp(join(tmpdir(), 'strata-boot-modes-'));

	roots.push(root);

	if (mode !== 'http') {
		return await bootAttempt(mode, root, database, 0, migrate);
	}

	// The server claims a free port itself; a listen conflict retries on the next one.
	return (await bootOnFreePort((port) => bootAttempt(mode, root, database, port, migrate))).value;
}

async function bootAttempt(
	mode: Mode,
	root: string,
	database: IsolatedPostgres,
	port: number,
	migrate: boolean,
) {
	const events: string[] = [];

	let owner: Application | undefined;

	const phase = () => owner?.state.phase ?? 'none';

	const record = (name: string) => events.push(`${name}:${phase()}`);

	const { boot: bootComposed } = composeDefinition<ApplicationAuthServices>({
		root,
		database: () => isolatedConnection(database),

		ensureDatabase: async ({ provision }) => {
			record(`database.ensure:provision=${provision}`);
		},
		migrate: async () => {
			record('database.migrate');
		},
		tenancy: 'none',
		frontend: 'api',
		register: { providers: resources(record, events) },
		createContextProviders: () => [
			{
				name: 'probe.context',
				register() {
					record('context.register');
				},
				boot() {
					record('context.boot');
				},
			},
		],
		auth: {
			token: createServiceToken<ApplicationAuthServices>('probe.auth'),
			create: () => ({
				metadata: () => ({
					authenticate: async () =>
						({ status: 'absent', user: null, credentialSource: null }) as const,
					memberships: async () => [],
					workspaceAbilities: () => [],
					tenant: async () => null,
				}),
				config: {
					signatureSecret: 'probe-secret',
					sessionCookie: { cookieName: 'probe_session', production: false },
					passwordConfirmation: { secret: 'probe-secret', cookieName: 'probe', ttlSeconds: 60 },
				},
			}),
		},
	});

	const app: BootstrappedApp = await bootComposed({
		mode,
		migrate,
		environment: {
			APP_ENV: 'development',
			APP_URL: 'http://localhost:3000',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			SESSION_SECRET: 'probe-application-secret-of-sufficient-length',
			SIGNED_URL_SECRET: 'probe-application-signed-secret-of-sufficient-length',
			DATABASE_URL: database.url,
			...(mode === 'worker' ? { REDIS_URL: process.env.REDIS_URL } : {}),
		},
		server: { port, native: { hostname: '127.0.0.1' } },
		onConstructed: (constructed) => {
			owner = constructed;
			owners.push(constructed);
			record('constructed');

			return undefined;
		},
		providers: [
			defineProvider({
				name: 'probe.boot-option',
				setup: () => {
					record('option.setup');
				},
			}),
		],
		transports: [
			{
				name: 'probe.transport',
				async setup(scope) {
					const available = scope.resolve(HEALTH_PROBES_TOKEN).available();

					// The caller's transports start first: the mode's server is not listening yet.
					const serving = port ? await listening(port) : undefined;

					events.push(`transport.setup:${phase()}:available=${available}:serving=${serving}`);
					await scope.acquire({
						name: 'probe.resource',
						open: () => ({ ok: true, value: {} }),
						close: async () => {
							// Every transport has stopped admitting work before any closes.
							const serving = port ? await listening(port) : undefined;

							events.push(`transport.close:${phase()}:serving=${serving}`);
						},
					});
				},
			},
		],
	});

	if (!owner) {
		throw new Error('The application was not constructed.');
	}

	record('resolved');

	return { app, owner, events, health: app.context.container };
}

const STARTUP = [
	'database.ensure:provision=false:none',
	'constructed:constructed',
	'service.open.first:starting',
	'service.open.second:starting',
	'option.setup:starting',
	'context.register:starting',
	'context.boot:starting',
	'resolved:ready',
];

function startup(mode: Mode): string[] {
	const serving = mode === 'http' ? false : undefined;

	return [
		...STARTUP.slice(0, -1),
		`transport.setup:starting:available=false:serving=${serving}`,
		...STARTUP.slice(-1),
	];
}

/**
 * Services stop, drain and flush before the caller's transport closes and close after it, each
 * service before the one it was built on.
 */
function shutdown(mode: Mode): string[] {
	const phase = (name: string) => [`service.${name}.second`, `service.${name}.first`];

	return [
		...phase('stop'),
		...phase('drain'),
		...phase('flush'),
		`transport.close:stopping:serving=${mode === 'http' ? false : undefined}`,
		...phase('close'),
	];
}

/** The fields each mode's result carries beyond those every mode shares. */
const OWN_FIELDS: Record<Mode, readonly string[]> = {
	http: ['server'],
	command: [
		'unmetCapabilities',
		'models',
		'services',
		'commandScope',
		'schedule',
		'seed',
		'outboxOperations',
	],
	worker: ['worker'],
	'outbox-worker': ['outboxWorker'],
};

const SHARED_FIELDS = [
	'application',
	'auditExport',
	'config',
	'context',
	'invoke',
	'mode',
	'outbox',
	'queue',
	'queueCapabilities',
	'queueServices',
	'registry',
	'routes',
	'url',
];

for (const mode of ['http', 'command', 'worker', 'outbox-worker'] as const) {
	const needsRedis = mode === 'worker';

	test.skipIf(needsRedis && !redisReachable)(
		`${mode} boot: providers, then the caller's transports, then the mode's, then ready`,
		async () => {
			const { app, owner, events } = await bootRecorded(mode);

			expect(events).toEqual(startup(mode));
			expect(app.mode).toBe(mode);
			expect(Object.keys(app).sort()).toEqual([...SHARED_FIELDS, ...OWN_FIELDS[mode]].sort());

			if (mode === 'http') {
				const ready = await fetch(new URL('/ready', app.server?.url));

				expect(ready.status).toBe(200);
			}

			expect((await owner.stop({ reason: 'TEST_DONE' })).successful).toBe(true);
			expect(events.slice(STARTUP.length + 1)).toEqual(shutdown(mode));
		},
	);
}

test('a boot that migrates provisions and migrates before the application exists', async () => {
	const { events } = await bootRecorded('command', true);

	expect(events.slice(0, 3)).toEqual([
		'database.ensure:provision=true:none',
		'database.migrate:none',
		'constructed:constructed',
	]);
});
