import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import { createAccountSchemaMigration } from '../../../src/bootstrap/auth/accountSchema.ts';
import { generatedRouteInventory } from '../../helpers/generatedRouteInventory.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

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

for (const tenancy of ['none', 'rls']) {
	for (const enabled of [false, true]) {
		test(`${tenancy} MFA=${enabled} serves the step consumers only when selected`, async () => {
			const args = ['--frontend=react', '--auth=cookie-token', `--tenancy=${tenancy}`];

			if (enabled) {
				args.push('--mfa');
			}

			expect(compileStarterFeatures(fixtureLayers(parseFixtureArgs(args))).decisions.mfa).toBe(
				enabled,
			);

			const paths = Object.keys(await generatedRouteInventory(args));

			for (const route of ['/api/v1/auth/mfa POST', '/login/mfa POST']) {
				expect(paths.includes(route)).toBe(enabled);
			}
		}, 60_000);
	}
}
