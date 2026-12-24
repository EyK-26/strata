import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	renderUserFactory,
	renderUserModel,
} from '../../../packages/strata-starter/src/renderModels.ts';
import { createAccountSchemaMigration } from '../../../src/bootstrap/auth/accountSchema.ts';
import { generatedRouteInventory } from '../../helpers/generatedRouteInventory.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

test('generated users always carry the TOTP step column outside the fillable fields', () => {
	const plan = compileStarterFeatures(fixtureLayers(parseFixtureArgs([])));

	const model = renderUserModel(plan);

	expect(model).toContain('mfa_last_totp_step: field.nullable(field.string())');
	expect(model.split('static $hidden = ')[1]).toContain('mfa_last_totp_step');
	expect(model.split('static $fillable = ')[1]?.split(' as const;')[0]).not.toContain(
		'mfa_last_totp_step',
	);
	expect(renderUserFactory(plan)).toContain('mfa_last_totp_step: null');
});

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
