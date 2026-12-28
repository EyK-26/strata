import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { composeApplication } from '../../../src/bootstrap/application/compose';
import { createAccountSchemaMigration } from '../../../src/bootstrap/auth/accountSchema';
import { assertAccountSchemaMatches } from '../../../src/bootstrap/auth/accountSchemaCheck';
import { defineAuth } from '../../../src/bootstrap/auth/accounts';
import type { Migration } from '../../../src/core/database/migrations/types';
import { User } from '../../helpers/definedUser';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';

const migration = (options: { rls?: boolean }) =>
	createAccountSchemaMigration('0001_account_schema', options);

test('the schema and the application have to agree on workspaces', () => {
	const none = [migration({ rls: false })];

	const rls = [migration({ rls: true })];

	const check = (migrations: Migration[], workspaces: boolean) => () =>
		assertAccountSchemaMatches(migrations, workspaces);

	expect(check(none, true)).toThrow(
		'has workspaces, but migration 0001_account_schema writes the account schema without them',
	);
	expect(check(rls, false)).toThrow(
		'has no workspaces, but migration 0001_account_schema writes the account schema with them',
	);
	expect(check(none, false)).not.toThrow();
	expect(check(rls, true)).not.toThrow();
	expect(check([], true)).not.toThrow();
});

test.each([
	[true, false],
	[undefined, true],
] as const)(
	'HTTP boot refuses workspaces %s over a schema written with rls: %s',
	async (workspaces, rls) => {
		const root = await mkdtemp(join(tmpdir(), 'strata-schema-'));

		const source = resolve(import.meta.dir, '../../../src/bootstrap/auth/accountSchema.ts');

		await Bun.write(
			join(root, 'src/db/migrations/0001_account_schema.ts'),
			`import { createAccountSchemaMigration } from ${JSON.stringify(source)};\n` +
				`export default createAccountSchemaMigration('0001_account_schema', { rls: ${rls} });\n`,
		);

		const app = composeApplication(
			{
				name: 'test',
				workspaces,
				auth: defineAuth({
					model: User,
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
			...(workspaces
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
	},
);
