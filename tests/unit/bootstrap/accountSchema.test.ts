import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { composeDefinition } from '../../../src/bootstrap/application/compose';
import { ApiToken, WorkspaceApiToken } from '../../../src/bootstrap/auth/accountModels';
import {
	createAccountSchemaMigration,
	createScimSchemaMigration,
} from '../../../src/bootstrap/auth/accountSchema';
import { assertAccountSchemaMatches } from '../../../src/bootstrap/auth/accountSchemaCheck';
import { defineAuth } from '../../../src/bootstrap/auth/accounts';
import type { Migration } from '../../../src/core/database/migrations/types';
import { modelColumns } from '../../../src/core/database/model';
import { User } from '../../helpers/definedUser';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';

async function statements(migration: Migration): Promise<string> {
	const recorded: string[] = [];

	await migration.up({ unsafe: async (sql: string) => recorded.push(sql) && [] } as never);

	return recorded.join('\n');
}

const migration = (options: { rls?: boolean; scim?: boolean }) =>
	createAccountSchemaMigration('0001_account_schema', options);

test('an application without tenancy gets no workspace table or column', async () => {
	const sql = await statements(migration({ rls: false }));

	expect(sql).not.toMatch(/CREATE TABLE (tenant|auth_scim_profiles) /);
	expect(sql.match(/CREATE TABLE users \([^;]*?\n {2}\)/)?.[0]).not.toContain('tenant_id');
	expect(sql.match(/CREATE TABLE api_tokens \([^;]*?\n {2}\)/)?.[0]).not.toContain('tenant_id');
	expect(sql).not.toContain('idx_users_tenant_id');
	expect(Object.keys(modelColumns(ApiToken))).not.toContain('tenant_id');
	expect(Object.keys(modelColumns(WorkspaceApiToken))).toContain('tenant_id');
});

test.each([{ rls: true }, { rls: false, scim: true }])(
	'%o writes the workspace column and the SCIM profiles, over no existing table',
	async (options) => {
		const sql = await statements(migration(options));

		expect(sql).toContain('CREATE TABLE tenant (');
		expect(sql).toContain('CREATE TABLE auth_scim_profiles (');
		expect(sql).toContain('REFERENCES tenant(id) ON DELETE NO ACTION');
		expect(sql).not.toMatch(/CREATE (UNIQUE )?(TABLE|INDEX) IF NOT EXISTS (users|sessions|tenant)/);
	},
);

test('a later SCIM migration adds what the base schema left out', async () => {
	const sql = await statements(createScimSchemaMigration('0002_scim'));

	expect(sql).toContain(
		'ALTER TABLE users ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenant(id) ON DELETE NO ACTION',
	);
	expect(sql).toContain('CREATE TABLE auth_scim_profiles (');
});

test('the account migrations roll back in one guarded statement, or directly on a fresh reset', async () => {
	for (const [written, guard] of [
		[createAccountSchemaMigration('0001'), 'IF EXISTS (SELECT 1 FROM "users") OR'],
		[createScimSchemaMigration('0002'), 'IF EXISTS (SELECT 1 FROM "auth_scim_profiles") THEN'],
	] as const) {
		const recorded: string[] = [];

		const db = { unsafe: async (sql: string) => recorded.push(sql) && [] } as never;

		await written.down(db);
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toContain(guard);

		recorded.length = 0;
		await written.down(db, { operation: 'fresh' });
		expect(recorded.every((sql) => /^(DROP|ALTER TABLE) /.test(sql))).toBe(true);
		expect(recorded.length).toBeGreaterThan(1);
	}
});

test('the schema and the application have to agree on tenancy and SCIM', () => {
	const none = [migration({ rls: false })];

	const rls = [migration({ rls: true })];

	const check =
		(migrations: Migration[], tenancy: 'none' | 'rls', scim = false) =>
		() =>
			assertAccountSchemaMatches(migrations, { tenancy, scim });

	expect(check(none, 'rls')).toThrow(
		'tenancy is "rls", but migration 0001_account_schema writes the account schema for tenancy "none"',
	);
	expect(check(rls, 'none')).toThrow(
		'tenancy is "none", but migration 0001_account_schema writes the account schema for tenancy "rls"',
	);
	expect(check(none, 'none', true)).toThrow('createScimSchemaMigration');
	expect(check([...none, createScimSchemaMigration('0002_scim')], 'none', true)).not.toThrow();
	expect(check(none, 'none')).not.toThrow();
	expect(check(rls, 'rls')).not.toThrow();
	expect(check([], 'rls')).not.toThrow();
});

test.each([
	['its own manifest', { dependencies: { '@getstrata/framework': '1' } }, undefined, true],
	['its development list', { devDependencies: { '@getstrata/framework': '1' } }, undefined, true],
	[
		'a workspace root above it',
		{},
		{ workspaces: ['apps/*'], dependencies: { '@getstrata/framework': '1' } },
		true,
	],
	[
		'a directory above that is no workspace',
		{},
		{ dependencies: { '@getstrata/framework': '1' } },
		false,
	],
	[
		'a workspace it is no member of',
		{},
		{ workspaces: { packages: ['packages/*'] }, dependencies: { '@getstrata/framework': '1' } },
		false,
	],
	['nothing', {}, undefined, false],
])(
	'the SCIM refusal names the import of an application declaring the framework in %s',
	async (_where, own, above, framework) => {
		const top = await mkdtemp(join(tmpdir(), 'strata-schema-'));

		const root = join(top, 'apps/shop');

		try {
			await mkdir(root, { recursive: true });
			await writeFile(join(root, 'package.json'), JSON.stringify(own));

			if (above) {
				await writeFile(join(top, 'package.json'), JSON.stringify(above));
			}

			expect(() =>
				assertAccountSchemaMatches([migration({ rls: false })], {
					tenancy: 'none',
					scim: true,
					root,
				}),
			).toThrow(
				`createScimSchemaMigration from "${framework ? '@getstrata/framework/migrations' : '@getstrata/bootstrap/auth/accountSchema'}"`,
			);
		} finally {
			await rm(top, { recursive: true, force: true });
		}
	},
);

test.each([
	['rls', 'none', {}],
	['none', 'rls', {}],
	['none', 'none', { scim: true }],
] as const)(
	'HTTP boot refuses a %s application over a %s schema',
	async (tenancy, schema, selection) => {
		const root = await mkdtemp(join(tmpdir(), 'strata-schema-'));

		const source = resolve(import.meta.dir, '../../../src/bootstrap/auth/accountSchema.ts');

		await writeFile(
			join(root, '0001_account_schema.ts'),
			`import { createAccountSchemaMigration } from ${JSON.stringify(source)};\n` +
				`export default createAccountSchemaMigration('0001_account_schema', { rls: ${schema === 'rls'} });\n`,
		);

		const app = composeDefinition({
			root,
			frontend: 'api',
			tenancy,
			database: () => ({ url: 'postgresql://runtime:secret@127.0.0.1:1/x' }),
			ensureDatabase: async () => {},
			migrations: { directory: '.' },
			auth: defineAuth({ model: User as never, guards: ['api'], mfa: false, ...selection }),
		} as never);

		const environment = {
			APP_ENV: 'local',
			APP_DATABASE_URL: 'postgresql://runtime:secret@127.0.0.1:1/x',
			MIGRATION_DATABASE_URL: 'postgresql://owner:secret@127.0.0.1:1/x',
			...(tenancy === 'rls'
				? { OPERATIONS_DATABASE_URL: 'postgresql://operations:secret@127.0.0.1:1/x' }
				: {}),
			DATABASE_URL: 'postgresql://runtime:secret@127.0.0.1:1/x',
			KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
			SCIM_BEARER_TOKEN: 'schema-scim-token',
		};

		const message = schema === tenancy ? 'createScimSchemaMigration' : 'writes the account schema';

		try {
			await expect(app.boot({ mode: 'http', environment })).rejects.toThrow(message);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);
