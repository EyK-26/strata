import { expect, spyOn, test } from 'bun:test';

import { DB } from '@getstrata/core/database/model';

import * as accountCreation from '../../src/bootstrap/auth/accountCreation';
import type { SeedContext } from '../../src/bootstrap/contracts';
import { createSeedRunner } from '../../src/bootstrap/seeding';

function runner(environment: Record<string, string>) {
	return createSeedRunner({
		environment,
		invoke: (() => {
			throw new Error('No execution may start.');
		}) as never,
		rls: false,
		services: {} as never,
		linking: {} as never,
		resolveTenant: undefined,
	});
}

test('a seed is refused outside development and given no workspace it cannot run in', async () => {
	const run = () => {
		throw new Error('The seed must not run.');
	};

	for (const APP_ENV of ['production', 'staging']) {
		await expect(runner({ APP_ENV })(run)).rejects.toThrow('disabled in production');
	}

	await expect(runner({ APP_ENV: 'local' })(run, { workspaceId: 2 })).rejects.toThrow(
		'only in an RLS application',
	);
});

test('an RLS seed is refused when requests run as a role that bypasses the policies', async () => {
	const role = {
		rolname: 'strata_app',
		rolsuper: true,
		rolbypassrls: true,
		owns_rls_tables: false,
		has_privileged_membership: false,
	};

	const seed = createSeedRunner({
		environment: {
			APP_ENV: 'local',
			TENANCY_DRIVER: 'rls',
			DATABASE_URL: 'postgresql://strata_app:secret@127.0.0.1:1/app',
		},
		invoke: ((_execution: unknown, work: (ports: unknown) => unknown) =>
			Promise.resolve(work({ database: { execute: async () => [role] } }))) as never,
		rls: true,
		services: {} as never,
		linking: {} as never,
		resolveTenant: async () => ({ id: 1, slug: 'default' }),
	});

	await expect(
		seed(() => {
			throw new Error('The seed must not run.');
		}),
	).rejects.toThrow('rolsuper or rolbypassrls');
});

/** An RLS runner over a fake database that records when the transaction commits. */
function rlsRunner(workspace: { id: number; slug: string } | null, journal: string[]) {
	const database = {
		execute: async () => [
			{
				rolname: 'strata_app',
				rolsuper: false,
				rolbypassrls: false,
				owns_rls_tables: false,
				has_privileged_membership: false,
			},
		],
	};

	return createSeedRunner({
		environment: {
			APP_ENV: 'local',
			TENANCY_DRIVER: 'rls',
			DATABASE_URL: 'postgresql://strata_app:secret@127.0.0.1:1/app',
		},
		invoke: ((_execution: unknown, work: (ports: unknown) => unknown) =>
			Promise.resolve(
				work({
					database,
					policy: {
						run: async (_database: unknown, _scope: unknown, seed: (tx: unknown) => unknown) => {
							await seed(database);
							journal.push('commit');
						},
					},
				}),
			)) as never,
		rls: true,
		accounts: {} as never,
		services: {} as never,
		linking: {} as never,
		resolveTenant: async () => workspace,
	});
}

test('a workspace that does not exist is refused by its number before the seed runs', async () => {
	const journal: string[] = [];

	await expect(
		rlsRunner(null, journal)(() => void journal.push('seed'), { workspaceId: 99 }),
	).rejects.toThrow('Workspace 99 does not exist');
	expect(journal).toEqual([]);
});

test('the accounts of a seed are reported only once it has committed', async () => {
	const journal: string[] = [];

	const accounts = spyOn(accountCreation, 'createSeedAccounts').mockImplementation(
		(_database, _storage, _tenantId, report) => ({
			linkIdentity: async () => ({ linked: true }),
			create: async () => {
				report('Created owner@example.test.');

				return { id: 1, created: true };
			},
		}),
	);

	const output = spyOn(console, 'log').mockImplementation((line) => void journal.push(line));

	const create = (context: SeedContext) => context.accounts.create({} as never);

	// The fake database holds no transaction for models to run in.
	const models = spyOn(DB, 'run').mockImplementation(((_database: unknown, work: () => unknown) =>
		work()) as never);

	try {
		const seed = rlsRunner({ id: 1, slug: 'default' }, journal);

		await seed(create);
		expect(journal).toEqual(['commit', 'Created owner@example.test.']);

		journal.length = 0;
		await expect(
			seed(async (context) => {
				await create(context);
				throw new Error('rolled back');
			}),
		).rejects.toThrow('rolled back');
		expect(journal).toEqual([]);
	} finally {
		accounts.mockRestore();
		output.mockRestore();
		models.mockRestore();
	}
});
