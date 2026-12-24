import { expect, spyOn, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BootMode } from '@getstrata/bootstrap/application';
import { withMigrationDatabase } from '@getstrata/bootstrap/databaseCommands';
import type { Application } from '@getstrata/core/contracts/application';
import { CORE_MAIL_TOKEN, CORE_STORAGE_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { createOutboxMigration } from '@getstrata/core/events/outbox';
import type { MailMessage, MailSender } from '@getstrata/core/mail/mailer';

import {
	type AppDefinition,
	type ApplicationAuthOptions,
	type ApplicationAuthServices,
	defineApp,
} from '../../src/bootstrap/application';
import { memoryStorageDriver } from '../fixtures/memoryStorageDriver';
import { redisTest } from '../helpers/infrastructure';
import {
	isolatedConnection,
	type IsolatedPostgres,
	withIsolatedPostgres,
} from '../helpers/isolatedPostgres';

const environment = (database: IsolatedPostgres) => ({
	APP_ENV: 'test',
	APP_URL: 'http://localhost:3000',
	DATABASE_URL: database.url,
	CACHE_DRIVER: 'array',
	QUEUE_DRIVER: 'sync',
	SESSION_SECRET: 'test-session-secret-of-sufficient-length',
	SIGNED_URL_SECRET: 'test-signed-secret-of-sufficient-length',
	// The stock driver would refuse this: an application driver replaces it.
	MAIL_DRIVER: 'smtp',
	DRIVER_LABEL: 'from-boot-environment',
});

function definition(
	database: IsolatedPostgres,
	root: string,
	received: { auth?: ApplicationAuthOptions },
	overrides: Partial<AppDefinition<ApplicationAuthServices>> = {},
): AppDefinition<ApplicationAuthServices> {
	return {
		root,
		database: () => isolatedConnection(database),
		models: [],

		outbox: { listeners: [] },
		tenancy: 'none',
		frontend: 'api',
		async migrate() {},
		discovery: { modules: [], jobs: [], listeners: [] },
		auth: {
			token: createServiceToken<ApplicationAuthServices>('fixture.drivers.auth'),
			create(options) {
				received.auth = options;

				return {
					metadata: () => ({
						authenticate: async () =>
							({ status: 'absent', user: null, credentialSource: null }) as const,
						memberships: async () => [],
						userTenantId: async () => 1,
						tenant: async () => null,
					}),
					config: {
						signatureSecret: 'fixture-signature-secret',
						sessionCookie: { cookieName: 'fixture_session', production: false },
						passwordConfirmation: {
							secret: 'fixture-confirmation-secret',
							cookieName: 'fixture_confirm',
							ttlSeconds: 60,
						},
					},
				};
			},
		},
		...overrides,
	};
}

async function withFixture(work: (database: IsolatedPostgres, root: string) => Promise<void>) {
	await withIsolatedPostgres(async (database) => {
		const root = await mkdtemp(join(tmpdir(), 'strata-application-drivers-'));

		try {
			await work(database, root);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
}

async function bootsEveryToken(mode: BootMode, extra: Record<string, string> = {}) {
	await withFixture(async (database, root) => {
		if (mode === 'outbox-worker') {
			await withMigrationDatabase(
				isolatedConnection(database),
				(db) => createOutboxMigration('test', { rls: false }).up(db),
				{ environment: { MIGRATION_DATABASE_URL: database.url }, grantRuntimePrivileges: false },
			);
		}

		const sent: MailMessage[] = [];

		const environments: unknown[] = [];

		const storage = memoryStorageDriver();

		const received: { auth?: ApplicationAuthOptions } = {};

		const app = defineApp(
			definition(database, root, received, {
				mail: (env) => {
					environments.push(env.DRIVER_LABEL);

					return {
						send: async (message) => {
							sent.push(message);
						},
					};
				},
				storage: (env) => {
					environments.push(env.DRIVER_LABEL);

					return storage;
				},
			}),
		);

		let application: Application | undefined;

		const boot = await app.bootstrapApp({
			mode,
			environment: { ...environment(database), ...extra },
			...(mode === 'http' ? { server: { port: 0, native: { hostname: '127.0.0.1' } } } : {}),
			onConstructed(owner) {
				application = owner;
			},
		});

		try {
			const { container, dependencies } = boot.context;

			const mail: MailSender = container.resolve(CORE_MAIL_TOKEN);

			// Account services and every other sender share the one application sender.
			const message = { to: 'member@example.test', subject: 'Reset', body: 'link' };

			const send = spyOn(mail, 'send');

			await received.auth?.mail.send(message);
			expect(send).toHaveBeenCalledWith(message);
			expect(sent).toEqual([message]);

			const files = container.resolve(CORE_STORAGE_TOKEN);

			expect(dependencies.storage).toBe(files);
			await files.put('notes/a.txt', 'stored');
			expect(new TextDecoder().decode(storage.objects.get('notes/a.txt'))).toBe('stored');
			// Each factory ran once, with this boot's environment.
			expect(environments).toEqual(['from-boot-environment', 'from-boot-environment']);
		} finally {
			ok(application);
			expect((await application.stop({ reason: 'TEST_DONE' })).successful).toBe(true);
		}
	});
}

for (const mode of ['command', 'http', 'outbox-worker'] as const) {
	test(`the application's mail and storage drivers back the documented tokens: ${mode}`, () =>
		bootsEveryToken(mode));
}

redisTest("the application's mail and storage drivers back the documented tokens: worker", () =>
	bootsEveryToken('worker', { REDIS_URL: process.env.REDIS_URL ?? '' }),
);

test('without application drivers the tokens resolve to the configured log mail and storage', async () => {
	await withFixture(async (database, root) => {
		const received: { auth?: ApplicationAuthOptions } = {};

		const app = defineApp(definition(database, root, received));

		let application: Application | undefined;

		const boot = await app.bootstrapApp({
			environment: { ...environment(database), MAIL_DRIVER: 'log' },
			onConstructed(owner) {
				application = owner;
			},
		});

		try {
			const { container, dependencies } = boot.context;

			const message = { to: 'member@example.test', subject: 'Reset', body: 'link' };

			const send = spyOn(container.resolve(CORE_MAIL_TOKEN), 'send');

			await received.auth?.mail.send(message);
			expect(send).toHaveBeenCalledWith(message);
			expect(dependencies.storage).toBe(container.resolve(CORE_STORAGE_TOKEN));
		} finally {
			ok(application);
			await application.stop({ reason: 'TEST_DONE' });
		}
	});
});

for (const [name, overrides, message] of [
	['a mail factory without a driver', { mail: () => undefined as never }, 'send method'],
	['a mail driver without send', { mail: () => ({}) as never }, 'send method'],
	[
		'a storage driver missing streams',
		{ mail: () => ({ send: async () => {} }), storage: () => ({ put() {} }) as never },
		'writeStream',
	],
] as const) {
	test(`${name} refuses the boot before any schema side effect`, async () => {
		await withFixture(async (database, root) => {
			let schemaChanges = 0;

			const app = defineApp(
				definition(
					database,
					root,
					{},
					{
						...overrides,
						migrate: async () => {
							schemaChanges++;
						},
					},
				),
			);

			await expect(
				app.bootstrapApp({ migrate: true, environment: environment(database) }),
			).rejects.toThrow(message);
			expect(schemaChanges).toBe(0);
		});
	});
}

test('the stock SMTP driver still validates its configuration at boot', async () => {
	await withFixture(async (database, root) => {
		const app = defineApp(definition(database, root, {}));

		await expect(app.bootstrapApp({ environment: environment(database) })).rejects.toThrow(
			'MAIL_HOST',
		);
	});
});
