import { expect, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BootMode } from '#bootstrap/application';
import type { Application } from '#core/contracts/application';
import { MAIL_TOKEN, STORAGE_TOKEN } from '#core/contracts/serviceTokens';
import type { MailMessage, MailSender } from '#core/mail/mailer';

import { composeApplication } from '../../src/bootstrap/application/compose';
import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { memoryStorageDriver } from '../fixtures/memoryStorageDriver';
import { withAdminConnection } from '../helpers/adminConnection';
import { redisTest } from '../helpers/infrastructure';
import {
	isolatedConnection,
	type IsolatedPostgres,
	UNOPENED_POSTGRES,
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
			await withAdminConnection(isolatedConnection(database), database.url, (db) =>
				createOutboxMigration('test', { rls: false }).up(db),
			);
		}

		const sent: MailMessage[] = [];

		const environments: unknown[] = [];

		const storage = memoryStorageDriver();

		const app = composeApplication(
			{
				name: 'test',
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
			},
			{ root },
		);

		let application: Application | undefined;

		const boot = await app.boot({
			mode,
			environment: { ...environment(database), ...extra },
			...(mode === 'http' ? { server: { port: 0, hostname: '127.0.0.1' } } : {}),
			onConstructed(owner) {
				application = owner;
			},
		});

		try {
			const { container, dependencies } = boot.context;

			const mail: MailSender = container.resolve(MAIL_TOKEN);

			const message = { to: 'member@example.test', subject: 'Reset', body: 'link' };

			await mail.send(message);
			// The driver also gets the signal that ends its send.
			expect(sent).toEqual([{ ...message, signal: expect.any(AbortSignal) }]);
			// Nothing of a mail that was sent waits for that signal.
			expect(
				sent.flatMap(({ signal }) => getEventListeners(signal as AbortSignal, 'abort')),
			).toEqual([]);

			// A caller's own signal ends it too.
			const signal = AbortSignal.abort(new Error('The caller stopped.'));

			await expect(mail.send({ ...message, signal })).rejects.toThrow('The caller stopped.');
			expect(sent).toHaveLength(1);

			const files = container.resolve(STORAGE_TOKEN);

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
		const app = composeApplication({ name: 'test' }, { root });

		let application: Application | undefined;

		const boot = await app.boot({
			environment: { ...environment(database), MAIL_DRIVER: 'log' },
			onConstructed(owner) {
				application = owner;
			},
		});

		try {
			const { container, dependencies } = boot.context;

			await container
				.resolve(MAIL_TOKEN)
				.send({ to: 'member@example.test', subject: 'Reset', body: 'link' });
			expect(dependencies.storage).toBe(container.resolve(STORAGE_TOKEN));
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
	test(`${name} refuses the boot before the database is read`, async () => {
		await withFixture(async (database, root) => {
			const app = composeApplication({ name: 'test', ...overrides }, { root });

			await expect(
				app.boot({
					migrate: true,
					environment: { ...environment(database), DATABASE_URL: UNOPENED_POSTGRES.url },
				}),
			).rejects.toThrow(message);
		});
	});
}

test('the stock SMTP driver still validates its configuration at boot', async () => {
	await withFixture(async (database, root) => {
		const app = composeApplication({ name: 'test' }, { root });

		await expect(app.boot({ environment: environment(database) })).rejects.toThrow('MAIL_HOST');
	});
});
