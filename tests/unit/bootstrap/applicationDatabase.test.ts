import { expect, spyOn, test } from 'bun:test';
import { tmpdir } from 'node:os';

import { createServiceToken } from '@getstrata/core/contracts/token';

import type {
	AppDefinition,
	ApplicationAuthServices,
} from '../../../src/bootstrap/application/compose';
import { composeDefinition } from '../../../src/bootstrap/application/compose';
import {
	environmentDatabase,
	environmentProvisioning,
} from '../../../src/bootstrap/application/database.ts';
import * as databaseCommands from '../../../src/bootstrap/databaseCommands.ts';
import * as databaseProvisioning from '../../../src/bootstrap/databaseProvisioning.ts';

const RUNTIME = 'postgres://runtime@127.0.0.1:1/app';

const definition: AppDefinition<ApplicationAuthServices> = {
	root: tmpdir(),
	frontend: 'api',
	tenancy: 'none',
	auth: {
		token: createServiceToken<ApplicationAuthServices>('database.default'),
		create: () => {
			throw new Error('A check must not create auth services.');
		},
	},
};

test('an application without its own database resolves the URL the environment names', () => {
	const { checkEnvironment } = composeDefinition(definition);

	expect(() => checkEnvironment({ APP_ENV: 'local' })).toThrow('DATABASE_URL');
	expect(() => checkEnvironment({ APP_ENV: 'local', DATABASE_URL: RUNTIME })).not.toThrow();
	// A command reaches the resolver without the boot schema in front of it.
	expect(() => environmentDatabase({ DATABASE_URL: ' ' })).toThrow(
		'Missing required settings: DATABASE_URL. Set them in .env (see .env.example) or the environment.',
	);
	expect(environmentDatabase({ APP_DATABASE_URL: RUNTIME }).url).toBe(RUNTIME);
});

test('provisioning passes what the environment names, with the RLS settings only under RLS', async () => {
	const ensure = spyOn(databaseCommands, 'ensureDatabase').mockImplementation(
		async (options) => options.runtimeUrl,
	);

	const environment = {
		APP_ENV: 'local',
		DATABASE_URL: RUNTIME,
		MIGRATION_DATABASE_URL: 'postgres://owner@127.0.0.1:1/app',
		OPERATIONS_DATABASE_URL: 'postgres://operations@127.0.0.1:1/app',
		STRATA_APP_PASSWORD: 'role-password',
		RLS_UNISOLATED_TABLES: ' plans, , countries ',
	};

	const runtimeGrants = {};

	try {
		await environmentProvisioning('none')({ provision: true, environment, runtimeGrants });
		await environmentProvisioning('rls')({ provision: false, environment, runtimeGrants });

		const shared = {
			runtimeUrl: RUNTIME,
			migrationUrl: environment.MIGRATION_DATABASE_URL,
			password: 'role-password',
			production: false,
			beforeMigration: undefined,
		};

		expect(ensure.mock.calls.map(([options]) => options)).toEqual([
			{ ...shared, provision: true },
			{
				...shared,
				provision: false,
				rls: true,
				operationsUrl: environment.OPERATIONS_DATABASE_URL,
				runtimeGrants,
				sharedRelations: ['plans', 'countries'],
			},
		]);
	} finally {
		ensure.mockRestore();
	}
});

test.each(['production', 'staging'])(
	'%s provisions only on request, with an explicit owner and role password',
	async (APP_ENV) => {
		const provision = spyOn(databaseProvisioning, 'provisionDatabaseRoles').mockResolvedValue();

		const ensure = environmentProvisioning('none');

		const environment = {
			APP_ENV,
			DATABASE_URL: 'postgres://runtime:secret@localhost/existing',
			MIGRATION_DATABASE_URL: 'postgres://runtime:secret@localhost/existing',
			STRATA_APP_PASSWORD: 'dev-strata-app-change-me',
		};

		try {
			expect(await ensure({ provision: false, environment })).toBe(environment.DATABASE_URL);
			await expect(
				ensure({
					provision: true,
					environment: {
						...environment,
						MIGRATION_DATABASE_URL: '',
						STRATA_APP_PASSWORD: 'explicit-private-role-password',
					},
				}),
			).rejects.toThrow('MIGRATION_DATABASE_URL');
			await expect(ensure({ provision: true, environment })).rejects.toThrow('STRATA_APP_PASSWORD');

			const chosen = { ...environment, STRATA_APP_PASSWORD: 'explicit-private-role-password' };

			await expect(ensure({ provision: true, environment: chosen })).rejects.toThrow(
				'distinct from the migration login',
			);
			expect(provision).not.toHaveBeenCalled();
			await ensure({
				provision: true,
				environment: {
					...chosen,
					MIGRATION_DATABASE_URL: 'postgres://owner:secret@localhost/existing',
				},
			});
			expect(provision).toHaveBeenCalledTimes(1);
		} finally {
			provision.mockRestore();
		}
	},
);
