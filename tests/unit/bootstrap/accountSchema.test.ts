import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { composeApplication } from '../../../src/bootstrap/application/compose';
import { createAccountSchemaMigration } from '../../../src/bootstrap/auth/accountSchema';
import { assertAccountSchemaMatches } from '../../../src/bootstrap/auth/accountSchemaCheck';
import { defineAuth } from '../../../src/bootstrap/auth/accounts';
import type { Migration } from '../../../src/core/database/migrations/types';
import { User, WorkspaceUser } from '../../helpers/definedUser';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';

const migration = (options: { rls?: boolean }) =>
	createAccountSchemaMigration('0001_account_schema', options);

test('the schema and the application have to agree on tenancy', () => {
	const none = [migration({ rls: false })];

	const rls = [migration({ rls: true })];

	const check = (migrations: Migration[], tenancy: 'none' | 'rls') => () =>
		assertAccountSchemaMatches(migrations, tenancy);

	expect(check(none, 'rls')).toThrow(
		'tenancy is "rls", but migration 0001_account_schema writes the account schema for tenancy "none"',
	);
	expect(check(rls, 'none')).toThrow(
		'tenancy is "none", but migration 0001_account_schema writes the account schema for tenancy "rls"',
	);
	expect(check(none, 'none')).not.toThrow();
	expect(check(rls, 'rls')).not.toThrow();
	expect(check([], 'rls')).not.toThrow();
});

test.each([
	['rls', undefined],
	[undefined, 'rls'],
] as const)('HTTP boot refuses a %s application over a %s schema', async (tenancy, schema) => {
	const root = await mkdtemp(join(tmpdir(), 'strata-schema-'));

	const source = resolve(import.meta.dir, '../../../src/bootstrap/auth/accountSchema.ts');

	await Bun.write(
		join(root, 'src/db/migrations/0001_account_schema.ts'),
		`import { createAccountSchemaMigration } from ${JSON.stringify(source)};\n` +
			`export default createAccountSchemaMigration('0001_account_schema', { rls: ${schema === 'rls'} });\n`,
	);

	const app = composeApplication(
		{
			name: 'test',
			...(tenancy ? { tenancy } : {}),
			auth: defineAuth({
				model: tenancy ? WorkspaceUser : User,
				guards: ['api'],
				mfa: false,
			}),
		},
		{ root },
	);

	const environment = {
		APP_ENV: 'local',
		APP_DATABASE_URL: 'postgresql://runtime:secret@127.0.0.1:1/x',
		MIGRATION_DATABASE_URL: 'postgresql://owner:secret@127.0.0.1:1/x',
		...(tenancy === 'rls'
			? { OPERATIONS_DATABASE_URL: 'postgresql://operations:secret@127.0.0.1:1/x' }
			: {}),
		DATABASE_URL: 'postgresql://runtime:secret@127.0.0.1:1/x',
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
	};

	try {
		await expect(app.boot({ mode: 'http', environment })).rejects.toThrow(
			'writes the account schema',
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
