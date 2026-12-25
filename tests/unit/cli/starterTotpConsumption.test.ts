import { expect, test } from 'bun:test';

import { createAccountSchemaMigration } from '../../../src/bootstrap/auth/accountSchema.ts';
import { generatedRouteInventory } from '../../helpers/generatedRouteInventory.ts';

test.each(['none', 'rls'])(
	'Postgres %s account schema creates the TOTP step column',
	async (tenancy) => {
		const statements: string[] = [];

		const db = { unsafe: async (sql: string) => statements.push(sql) && [] };

		await createAccountSchemaMigration('0001_account_schema', { rls: tenancy === 'rls' }).up(
			db as never,
		);

		expect(statements.join('\n')).toContain('mfa_last_totp_step BIGINT');
	},
);

test.each(['none', 'rls'])(
	'a %s app serves the step consumers',
	async (tenancy) => {
		const paths = Object.keys(
			await generatedRouteInventory([
				'--frontend=react',
				'--auth=cookie-token',
				`--tenancy=${tenancy}`,
			]),
		);

		for (const route of ['/api/v1/auth/mfa POST', '/login/mfa POST']) {
			expect(paths).toContain(route);
		}
	},
	60_000,
);
