import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	renderAuthDirectory,
	renderAuthProvider,
} from '../../../packages/strata-starter/src/renderAuth.ts';
import { renderAuthHttp } from '../../../packages/strata-starter/src/renderAuthFlows.ts';
import { renderStarterSchemaMigration } from '../../../packages/strata-starter/src/renderMigrations.ts';
import {
	renderUserFactory,
	renderUserModel,
} from '../../../packages/strata-starter/src/renderModels.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

for (const tenancy of ['none', 'rls']) {
	for (const enabled of [false, true]) {
		test(`Postgres ${tenancy} MFA=${enabled} aligns schema and step consumers`, () => {
			const args = ['--frontend=react', '--auth=cookie-token', `--tenancy=${tenancy}`];

			if (enabled) {
				args.push('--mfa');
			}

			const plan = compileStarterFeatures(fixtureLayers(parseFixtureArgs(args)));

			const schema = renderStarterSchemaMigration(plan);

			const model = renderUserModel(plan);

			const factory = renderUserFactory(plan);

			const http = renderAuthHttp(plan);

			expect(schema.includes('mfa_last_totp_step BIGINT')).toBe(enabled);
			expect(model.includes('mfa_last_totp_step: field.nullable(field.string())')).toBe(enabled);
			expect(factory.includes('mfa_last_totp_step: null')).toBe(enabled);
			expect(model.split('static $fillable = ')[1]?.split(' as const;')[0]).not.toContain(
				'mfa_last_totp_step',
			);
			expect(renderAuthProvider(plan)).toContain('createAccountServices(options,');
			expect(renderAuthProvider(plan)).not.toContain('createPersistentAuthManager');

			// The workflows consume TOTP steps; the directory selects the step column.
			expect(renderAuthDirectory(plan).includes('  mfa: true,')).toBe(enabled);

			for (const controller of ['AuthController', 'AuthWebController']) {
				const source = http.files[`http/controllers/${controller}.ts`] ?? '';

				expect(source.includes('authServices.workflows.enrollMfa(')).toBe(enabled);
				expect(source).not.toMatch(/findTotpStep|persistAcceptedTotpStep|mfa_last_totp_step/);
			}

			if (enabled) {
				expect(model.split('static $hidden = ')[1]).toContain('mfa_last_totp_step');
				expect(http.files['http/controllers/AuthWebController.ts']).toContain(
					'authServices.workflows.completeMfaChallenge(',
				);
			}
		});
	}
}
