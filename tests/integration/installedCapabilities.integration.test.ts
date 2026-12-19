import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { migrateDatabase } from '@getstrata/core/database/migrations';
import { SQL } from 'bun';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../packages/strata-starter/src/generate.ts';
import { installCapability } from '../../packages/strata-starter/src/installCapability.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../packages/strata-starter/src/parseArgs.ts';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

type Migration = Parameters<typeof migrateDatabase>[1][number];

for (const tenancy of ['none', 'rls']) {
	test(`installed capabilities migrate existing ${tenancy} users without rebuilding the app`, async () => {
		await withIsolatedPostgres(async ({ url }) => {
			const root = await mkdtemp(join(tmpdir(), 'installed-auth-'));

			const app = join(root, 'shop');

			const database = new SQL(postgresUrlOptions(url));

			const templateRoot = resolveTemplateRoot();

			try {
				generateProject({
					projectName: 'shop',
					targetDir: app,
					templateRoot,
					layers: layersFromFlags(parseCreateStrataArgs(['shop', '--yes', `--tenancy=${tenancy}`])),
				});

				const load = async (file: string): Promise<Migration> =>
					(await import(join(app, file))).default;

				const migrations = [
					await load('src/db/migrations/0001_starter_schema.ts'),
					await load('src/db/migrations/0008_auth_credential_indexes.ts'),
				];

				const migrate = () => migrateDatabase(database, migrations);

				expect(await migrate()).toBe(2);

				if (tenancy === 'rls') {
					await database.unsafe("INSERT INTO tenant (slug) VALUES ('default'), ('other')");
				}

				await database.unsafe(
					tenancy === 'rls'
						? "INSERT INTO users (name, email, email_lookup, password, tenant_id) VALUES ('Buyer', 'buyer@example.test', 'buyer@example.test', 'fixture', 1)"
						: "INSERT INTO users (name, email, email_lookup, password) VALUES ('Buyer', 'buyer@example.test', 'buyer@example.test', 'fixture')",
				);

				for (const command of ['install:api', 'install:oidc', 'install:saml', 'install:scim']) {
					const paths = installCapability(app, command, templateRoot, generateProject);

					for (const file of paths.filter((path) => path.startsWith('src/db/migrations/'))) {
						migrations.push(await load(file));
					}
				}

				expect(await migrate()).toBe(4);
				expect(await migrate()).toBe(0);
				expect(await database.unsafe('SELECT name, tenant_id FROM users')).toEqual([
					{ name: 'Buyer', tenant_id: 1 },
				]);
				await database.unsafe("INSERT INTO auth_saml_assertions (assertion_id) VALUES ('receipt')");

				if (tenancy === 'rls') {
					const insert =
						"INSERT INTO api_tokens (user_id, name, token_hash, tenant_id) VALUES (1, 'client', 'fixture', $1)";

					await expect(database.unsafe(insert, [2])).rejects.toMatchObject({ errno: '23503' });
					await expect(database.unsafe(insert, [1])).rejects.toMatchObject({ errno: '23503' });
					await database.unsafe(
						"INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES (1,1,'member','active')",
					);
					await database.unsafe(insert, [1]);
					await database.unsafe('DELETE FROM workspace_memberships WHERE tenant_id = 1');
					expect(await database.unsafe('SELECT id FROM api_tokens')).toHaveLength(0);
				}
			} finally {
				await database.close();
				await rm(root, { force: true, recursive: true });
			}
		}, 'installed_auth');
	}, 20_000);
}
