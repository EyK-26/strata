import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildApplication, defineApplication } from '#bootstrap/application';

import { withMigrationDatabase } from '../../src/bootstrap/databaseCommands';
import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { createIsolatedPostgres, isolatedConnection } from '../helpers/isolatedPostgres';

test('the retry budget of "outbox" is the one a published delivery records', async () => {
	const database = await createIsolatedPostgres('application_settings');

	const root = await mkdtemp(join(tmpdir(), 'strata-application-settings-'));

	const app = defineApplication({
		name: 'settings',
		outbox: { maxAttempts: 2 },
		register: {
			models: [],
			policies: [],
			jobs: [],
			providers: [],
			modules: [],
			listeners: [{ name: 'settings.effect', event: 'settings.created', async handle() {} }],
			schedule() {},
		},
	});

	try {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(join(root, 'src/app.ts'), 'export default {};');
		await withMigrationDatabase(
			isolatedConnection(database),
			(db) => createOutboxMigration('test', {}).up(db),
			{ environment: { MIGRATION_DATABASE_URL: database.url }, grantRuntimePrivileges: false },
		);

		const boot = await (
			await buildApplication(app, { root })
		).boot({
			environment: {
				APP_ENV: 'development',
				APP_URL: 'http://localhost:3000',
				DATABASE_URL: database.url,
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				MAIL_DRIVER: 'log',
			},
		});

		try {
			const command = { kind: 'command', actor: { kind: 'system', policy: 'fixture' } } as const;

			const budget = await boot.invoke(command, ({ database }) =>
				database.transaction(async (tx) => {
					await boot.outbox.publish(tx, 'settings.created', {}, { tenantId: null });

					return tx.execute<{ max_attempts: number }>({
						text: 'SELECT max_attempts FROM strata_outbox_delivery',
						params: [],
					});
				}),
			);

			expect(budget).toEqual([{ max_attempts: 2 }]);
		} finally {
			await boot.application.stop();
		}
	} finally {
		await database.drop();
		await rm(root, { recursive: true, force: true });
	}
});

test('"queue.identity" without a signed handoff is refused', async () => {
	const app = defineApplication({
		name: 'settings',
		// An untyped caller can pass anything; the boot checks what it will verify jobs with.
		queue: { identity: { handoff: {} as never } },
		register: {
			models: [],
			policies: [],
			jobs: [],
			providers: [],
			modules: [],
			listeners: [],
			observers: [],
			schedule() {},
		},
	});

	await expect(buildApplication(app, { root: import.meta.dir })).rejects.toThrow(
		'Queue identity requires a signed handoff.',
	);
});
