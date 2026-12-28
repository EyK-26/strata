import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	defaultOperationsDatabaseUrl,
	operationsRoleName,
} from '../../../packages/create-strata/src/databaseDefaults.ts';
import { parseFlags } from '../../../packages/create-strata/src/flags.ts';
import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/create-strata/src/generate.ts';
import {
	ensureLocalPostgresOperationsRole,
	postgresOperationsRoleSql,
	resolveLocalOperationsRole,
} from '../../../src/bootstrap/postgresOperationsRole.ts';

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

for (const workspaces of [true, false]) {
	test(`generated settings ${workspaces ? 'name the operations login with' : 'have no operations login without'} workspaces`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-local-operations-'));

		roots.push(root);
		const app = join(root, 'app');

		generateProject({
			projectName: 'local-ops',
			targetDir: app,
			flags: parseFlags([
				'local-ops',
				'--yes',
				...(workspaces ? ['--workspaces'] : []),
				'--frontend=api',
			]),
			templateRoot: resolveTemplateRoot(),
		});
		const env = await readFile(join(app, '.env.example'), 'utf8');

		if (workspaces) {
			expect(env).toContain(`OPERATIONS_DATABASE_URL=${defaultOperationsDatabaseUrl('local-ops')}`);
			// `strata migrate` grants the roles what the application declares.
			expect(await readFile(join(app, 'src/app.ts'), 'utf8')).toContain('  runtimeGrants,\n');
		} else {
			expect(env).not.toContain('OPERATIONS_DATABASE_URL');
			expect(await Bun.file(join(app, 'src/db/runtimeGrants.ts')).exists()).toBe(false);
		}
	});
}

test('local operations URLs require separate credentials on the same loopback database', () => {
	const runtimeUrl = 'postgresql://app:runtime-private@localhost/owned';

	const migrationUrl = 'postgresql://postgres:migration-private@localhost/owned';

	const valid = {
		runtimeUrl,
		migrationUrl,
		operationsUrl: 'postgresql://owned_operations:operations-private@localhost/owned',
	};

	expect(() =>
		resolveLocalOperationsRole({ runtimeUrl, operationsUrl: valid.operationsUrl }),
	).toThrow('MIGRATION_DATABASE_URL');
	expect(resolveLocalOperationsRole(valid)).toMatchObject({
		database: 'owned',
		role: 'owned_operations',
		password: 'operations-private',
	});
	for (const operationsUrl of [
		undefined,
		'postgresql://app:runtime-private@localhost/owned',
		migrationUrl,
		'postgresql://owned_operations:operations-private@provider.example/owned',
		'postgresql://owned_operations:operations-private@localhost/other',
		'postgresql://owned_operations:operations-private@localhost:5433/owned',
		'postgresql://owned_operations:operations-private@localhost/owned?host=provider.example',
	]) {
		let failure: unknown;

		try {
			resolveLocalOperationsRole({ runtimeUrl, migrationUrl, operationsUrl });
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(TypeError);
		expect(String(failure)).not.toContain('private');
	}

	expect(operationsRoleName('long-project-name-'.repeat(8)).length).toBeLessThanOrEqual(63);
	expect(operationsRoleName('long-project-name-'.repeat(8))).not.toBe(
		operationsRoleName(`${'long-project-name-'.repeat(8)}other`),
	);
});

test('operations provisioning never accesses PostgreSQL in production or staging', async () => {
	let calls = 0;

	const sql = {
		async unsafe<T>(): Promise<T[]> {
			calls++;

			return [];
		},
	};

	const options = resolveLocalOperationsRole({
		runtimeUrl: 'postgresql://app:private@localhost/owned',
		operationsUrl: 'postgresql://operations:other-private@localhost/owned',
		migrationUrl: 'postgresql://postgres:migration-private@localhost/owned',
	});

	for (const APP_ENV of ['production', 'staging']) {
		await expect(ensureLocalPostgresOperationsRole(sql, options, { APP_ENV })).rejects.toThrow(
			'must be provisioned externally',
		);
	}

	expect(calls).toBe(0);
});

test('operations role provisioning safely quotes local passwords in a PostgreSQL block', () => {
	const role = { database: 'owned', role: 'owned_operations' };

	const sql = postgresOperationsRoleSql({ ...role, password: "value'$strata_operations$\\end" });

	expect(sql).toContain("PASSWORD E'value''\\044strata_operations\\044\\\\end'");
	expect(() => postgresOperationsRoleSql({ ...role, password: 'a\0b' })).toThrow(
		'Invalid local operations password.',
	);
});
