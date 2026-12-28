import { expect, test } from 'bun:test';

import { createAccountSchemaMigration } from '../../../src/bootstrap/auth/accountSchema.ts';
import { generatedRouteInventory } from '../../helpers/generatedRouteInventory.ts';

test.each([false, true])(
	'the account schema with rls: %s creates the TOTP step column',
	async (rls) => {
		const statements: string[] = [];

		const db = { unsafe: async (sql: string) => statements.push(sql) && [] };

		await createAccountSchemaMigration('0001_account_schema', { rls }).up(db as never);

		expect(statements.join('\n')).toContain('mfa_last_totp_step BIGINT');
	},
);

test.each([false, true])('an app serves the step consumers, workspaces %s', async (workspaces) => {
	const paths = Object.keys(
		await generatedRouteInventory([
			'--frontend=react',
			'--api-tokens',
			...(workspaces ? ['--workspaces'] : []),
		]),
	);

	for (const route of ['/api/v1/auth/mfa POST', '/login/mfa POST']) {
		expect(paths).toContain(route);
	}
});
