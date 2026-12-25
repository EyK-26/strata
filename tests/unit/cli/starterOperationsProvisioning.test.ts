import { afterEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	defaultOperationsDatabaseUrl,
	operationsRoleName,
} from '../../../packages/strata-starter/src/databaseDefaults.ts';
import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import {
	ensureLocalPostgresOperationsRole,
	postgresOperationsRoleSql,
	resolveLocalOperationsRole,
} from '../../../src/bootstrap/postgresOperationsRole.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

for (const tenancy of ['rls', 'none'] as const) {
	test(`generated ${tenancy} operations settings and Docker init are explicit`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-local-operations-'));

		roots.push(root);
		const app = join(root, 'app');

		generateProject({
			projectName: 'local-ops',
			targetDir: app,
			layers: fixtureLayers(
				parseFixtureArgs([
					'local-ops',
					'--yes',
					`--tenancy=${tenancy}`,
					'--frontend=api',
					'--docker-services=postgres',
				]),
			),
			templateRoot: resolveTemplateRoot(),
		});
		const env = await readFile(join(app, '.env.example'), 'utf8');

		const sql = await readFile(join(app, 'db/ensure-postgres-app-role.sql'), 'utf8');

		// One role script: Compose mounts it as the init script, so the copies cannot drift.
		expect(existsSync(join(app, 'docker/postgres-init'))).toBe(false);
		expect(await readFile(join(app, 'docker-compose.yml'), 'utf8')).toContain(
			'./db/ensure-postgres-app-role.sql:/docker-entrypoint-initdb.d/01-strata-app-role.sql:ro',
		);
		expect(sql).toContain(
			'NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS',
		);

		if (tenancy === 'rls') {
			const url = defaultOperationsDatabaseUrl('local-ops');

			expect(env).toContain(`OPERATIONS_DATABASE_URL=${url}`);
			// The repeatable role script manages the app's declared tables like the migrations.
			expect(sql).toContain("WHEN 'initial_admin_provisioning' THEN NULL");
			expect(await readFile(join(app, 'src/app.ts'), 'utf8')).toContain('  runtimeGrants,\n');
			expect(sql).toContain(`CREATE ROLE "${operationsRoleName('local-ops')}"`);
			expect(sql).toContain('NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT BYPASSRLS');
			expect(sql).not.toContain(`ALTER ROLE "${operationsRoleName('local-ops')}"`);
		} else {
			expect(env).not.toContain('OPERATIONS_DATABASE_URL');
			expect(sql).not.toContain('initial_admin_provisioning');
			expect(await Bun.file(join(app, 'src/db/runtimeGrants.ts')).exists()).toBe(false);
			expect(sql).not.toContain('NOINHERIT BYPASSRLS');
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
