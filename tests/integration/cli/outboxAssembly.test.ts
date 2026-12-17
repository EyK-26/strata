import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createServiceToken } from '@getstrata/core/contracts/token';
import { createOutboxMigration } from '@getstrata/core/events/outbox';

import { createOutboxFailedCommands } from '../../../packages/strata-cli/src/outboxFailed';
import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import { defaultLayers } from '../../../packages/strata-starter/src/presets';
import {
	renderConfigTs,
	renderCreateAppTs,
} from '../../../packages/strata-starter/src/renderBootstrap';
import {
	type ApplicationAuthServices,
	type BootstrappedApp,
	defineApp,
} from '../../../src/bootstrap/application';
import { withMigrationDatabase } from '../../../src/bootstrap/databaseCommands';
import {
	createIsolatedPostgres,
	isolatedConnection,
	type IsolatedPostgres,
} from '../../helpers/isolatedPostgres';

for (const tenancy of ['none', 'rls'] as const) {
	test(`generated ${tenancy} outbox delegates ownership with explicit tenancy and listeners`, () => {
		const plan = compileStarterFeatures({
			...defaultLayers(),
			tenancy,
		});

		const bootstrap = renderCreateAppTs(plan);

		expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(bootstrap)).not.toThrow();
		expect(bootstrap).toContain('import { listeners } from "../outbox/registry.ts";');
		expect(bootstrap).toContain('from "@getstrata/bootstrap/application"');
		expect(bootstrap).toContain('outbox: { listeners }');
		expect(renderConfigTs(plan, 'outbox-app')).toContain(`"tenancy": "${tenancy}"`);
		expect(bootstrap).not.toContain('new SqlOutbox');
	});
}

test('packaged outbox keeps its original application transaction and worker shutdown owner', async () => {
	const previous = { ...process.env };

	const directory = await mkdtemp(join(tmpdir(), 'strata-outbox-assembly-'));

	const apps: BootstrappedApp[] = [];

	let bootCommand: (() => Promise<BootstrappedApp>) | undefined;

	// One database per application, created before the test clears the ambient database settings.
	const databases: IsolatedPostgres[] = [];

	try {
		for (let index = 0; index < 2; index++) {
			databases.push(await createIsolatedPostgres('b2_outbox_asm'));
		}

		for (const key of [
			'DATABASE_URL',
			'APP_DATABASE_URL',
			'MIGRATION_DATABASE_URL',
			'FRONTEND_MODE',
			'TENANCY_DRIVER',
			'REDIS_URL',
		]) {
			delete process.env[key];
		}

		Object.assign(process.env, {
			APP_ENV: 'local',
			NODE_ENV: 'test',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
		});
		for (let index = 0; index < 2; index++) {
			const database = databases[index];

			if (!database) {
				throw new Error('Missing isolated database.');
			}

			const connection = isolatedConnection(database);

			const factory = defineApp({
				root: directory,
				database: () => connection,
				models: [],
				repositories: [],
				tenancy: 'none',
				frontend: 'api',
				defaults: { DATABASE_URL: database.url },
				outbox: {
					listeners: [
						{ name: 'example-listener', event: 'example.created', handle: async () => {} },
					],
				},
				migrate: () =>
					// The ambient database settings are cleared above: name the administrator explicitly.
					withMigrationDatabase(
						connection,
						(db) => createOutboxMigration('outbox', 'pgsql').up(db),
						{
							environment: { MIGRATION_DATABASE_URL: database.url },
							grantRuntimePrivileges: false,
						},
					),
				auth: {
					token: createServiceToken<ApplicationAuthServices>(`auth-${index}`),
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
							sessionCookie: { cookieName: 'fixture', production: false },
							passwordConfirmation: {
								secret: 'fixture-secret',
								cookieName: 'confirm',
								ttlSeconds: 60,
							},
						},
					}),
				},
			});

			if (index === 1) {
				bootCommand = () => factory.bootstrapApp({ migrate: false, mode: 'command' });
			}

			apps.push(
				await factory.bootstrapApp({
					migrate: true,
					...(index === 0 ? { mode: 'outbox-worker' as const } : {}),
				}),
			);
		}

		const [first, second] = apps;

		if (!first?.outboxWorker || !second) {
			throw new Error('Missing original applications.');
		}

		await first.invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'test.publish' } },
			({ database }) =>
				database.transaction((tx) =>
					first.outbox.publish(tx, 'example.created', { id: 1 }, { tenantId: null }),
				),
		);
		await expect(
			second.invoke(
				{ kind: 'command', actor: { kind: 'system', policy: 'test.cross-owner' } },
				({ database }) =>
					database.transaction((tx) =>
						first.outbox.publish(tx, 'example.created', { id: 2 }, { tenantId: null }),
					),
			),
		).rejects.toThrow();
		expect(second.outboxWorker).toBeUndefined();
		expect(first.outboxOperations).toBeUndefined();
		expect(Object.keys(first.outbox)).toEqual(['publish']);

		const operations = second.outboxOperations;

		if (!bootCommand || !operations) {
			throw new Error('Missing command-owned outbox operations.');
		}

		await second.invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'test.outbox-failed' } },
			({ database }) =>
				database.transaction(async (selected) => {
					for (const id of ['late-failure', 'early-failure', 'already-pending']) {
						await second.outbox.publish(
							selected,
							'example.created',
							{ secret: 'private-payload' },
							{ id, tenantId: null },
						);
					}

					await selected.execute({
						text: `UPDATE strata_outbox_delivery SET status = 'failed', attempts = 2,
							available_at = CASE event_id WHEN 'late-failure' THEN 20 ELSE 10 END,
							error_code = CASE event_id WHEN 'late-failure' THEN 'listener_failed'
								ELSE 'private-persisted-code' END, error_message = 'private-persisted-message'
							WHERE event_id != 'already-pending'`,
						params: [],
					});
				}),
		);
		expect(await operations.listFailed(1)).toEqual([
			{
				eventId: 'late-failure',
				listenerName: 'example-listener',
				attempts: 2,
				maxAttempts: 5,
				errorCode: 'listener_failed',
			},
		]);
		await expect(operations.listFailed(101)).rejects.toThrow('Failed outbox limit');
		const commandApps: BootstrappedApp[] = [];

		const openCommandApp = bootCommand;

		const cli = createOutboxFailedCommands(async () => {
			const owned = await openCommandApp();

			commandApps.push(owned);

			return owned;
		});

		const output = spyOn(console, 'log').mockImplementation(() => {});

		try {
			await expect(cli.outboxFailedCommand('0')).rejects.toThrow('Usage: bun strata outbox:failed');
			await expect(cli.outboxReplayCommand('late-failure')).rejects.toThrow(
				'Usage: bun strata outbox:replay',
			);
			expect(commandApps).toHaveLength(0);
			await cli.outboxFailedCommand();

			expect(output).toHaveBeenCalledWith(
				'late-failure example-listener (2/5 attempts) listener_failed',
			);
			expect(output).toHaveBeenCalledWith('early-failure example-listener (2/5 attempts) unknown');
			expect(output.mock.calls.flat().join('\n')).not.toContain('private-');
			await cli.outboxReplayCommand('late-failure', 'example-listener');
			expect(output).toHaveBeenCalledWith('Requeued late-failure for example-listener.');
			await expect(cli.outboxReplayCommand('late-failure', 'example-listener')).rejects.toThrow(
				'Failed outbox delivery not found.',
			);
			expect((await operations.listFailed()).map(({ eventId }) => eventId)).toEqual([
				'early-failure',
			]);
			expect(commandApps).toHaveLength(3);
			expect(commandApps.every(({ application }) => application.state.phase === 'stopped')).toBe(
				true,
			);
		} finally {
			output.mockRestore();
			apps.push(...commandApps);
		}

		const running = first.outboxWorker.start();

		const stopped = await first.application.stop();

		expect(stopped).toMatchObject({ successful: true });
		await running;
		await first.outboxWorker.completion;
	} finally {
		for (const app of apps) {
			await app.application.stop();
		}

		for (const key of Object.keys(process.env)) {
			if (!(key in previous)) {
				delete process.env[key];
			}
		}

		Object.assign(process.env, previous);
		await rm(directory, { recursive: true, force: true });

		for (const database of databases) {
			await database.drop();
		}
	}
});
