import { expect, spyOn, test } from 'bun:test';
import { tmpdir } from 'node:os';

import { composeApplication } from '../../../src/bootstrap/application/compose';
import * as databaseCommands from '../../../src/bootstrap/databaseCommands.ts';
import * as databaseProvisioning from '../../../src/bootstrap/databaseProvisioning.ts';
import { provisionEnvironmentDatabase } from '../../../src/bootstrap/resolvedDatabase.ts';

const RUNTIME = 'postgres://runtime@127.0.0.1:1/app';

test('the environment names the runtime connection', () => {
	const { checkEnvironment } = composeApplication({ name: 'test' }, { root: tmpdir() });

	expect(() => checkEnvironment({ APP_ENV: 'local' })).toThrow('DATABASE_URL');
	expect(() => checkEnvironment({ APP_ENV: 'local', DATABASE_URL: RUNTIME })).not.toThrow();
	// A command reaches the resolver without the boot schema in front of it.
	expect(() => databaseCommands.resolveDatabaseOptions({ DATABASE_URL: ' ' })).toThrow(
		'Missing required settings: DATABASE_URL. Set them in .env (see .env.example) or the environment.',
	);
	expect(databaseCommands.resolveDatabaseOptions({ APP_DATABASE_URL: RUNTIME }).url).toBe(RUNTIME);
});

test('a declaration the migration would refuse stops before a database is created', async () => {
	for (const [declaration, message] of [
		[
			{ runtimeGrants: { framework_migrations: { privileges: ['SELECT'] } } },
			'Table "framework_migrations" is a framework table',
		],
		[{ sharedRelations: ['t'.repeat(64)] }, 'Postgres shared relation name'],
	] as const) {
		// Nothing listens on port 1: the first connection would fail with another message.
		await expect(
			databaseCommands.ensureDatabase({
				runtimeUrl: RUNTIME,
				migrationUrl: 'postgres://owner:secret@127.0.0.1:1/app',
				operationsUrl: 'postgres://operations:secret@127.0.0.1:1/app',
				workspaces: true,
				...declaration,
			}),
		).rejects.toThrow(message);
	}
});

test('provisioning passes what the environment names, with the settings of workspaces only when it has them', async () => {
	const ensure = spyOn(databaseCommands, 'ensureDatabase').mockResolvedValue();

	const environment = {
		APP_ENV: 'local',
		DATABASE_URL: RUNTIME,
		MIGRATION_DATABASE_URL: 'postgres://owner@127.0.0.1:1/app',
		OPERATIONS_DATABASE_URL: 'postgres://operations@127.0.0.1:1/app',
		RLS_UNISOLATED_TABLES: ' plans, , countries ',
	};

	const runtimeGrants = {};

	try {
		await provisionEnvironmentDatabase(environment, false, runtimeGrants);
		await provisionEnvironmentDatabase(environment, true, runtimeGrants);

		const shared = {
			runtimeUrl: RUNTIME,
			migrationUrl: environment.MIGRATION_DATABASE_URL,
		};

		expect(ensure.mock.calls.map(([options]) => options)).toEqual([
			{ ...shared, workspaces: false },
			{
				...shared,
				workspaces: true,
				operationsUrl: environment.OPERATIONS_DATABASE_URL,
				runtimeGrants,
				sharedRelations: ['plans', 'countries'],
			},
		]);
	} finally {
		ensure.mockRestore();
	}
});

test.each([
	['strata_app', 'postgres://strata_app:own%40password@localhost/app', 'own@password'],
	['shop_runtime', 'postgres://shop_runtime:own@localhost/app', 'own'],
	[undefined, 'postgres://postgres:admin@localhost/app', 'dev-strata-app-change-me'],
])(
	'a missing role %s is provisioned with the password the application connects with',
	async (role, DATABASE_URL, password) => {
		const provision = spyOn(databaseProvisioning, 'provisionDatabaseRoles').mockResolvedValue();

		try {
			await provisionEnvironmentDatabase({ APP_ENV: 'local', DATABASE_URL }, false);

			expect(provision.mock.calls[0]?.[0]).toMatchObject({ role, password });
		} finally {
			provision.mockRestore();
		}
	},
);
