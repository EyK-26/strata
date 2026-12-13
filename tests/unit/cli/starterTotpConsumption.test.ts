import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import { renderAuthProvider } from '../../../packages/strata-starter/src/renderAuth.ts';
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
			const args = ['--frontend=react', '--auth=cookie-token-jwt', `--tenancy=${tenancy}`];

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
			expect(renderAuthProvider(plan)).toContain('createPersistentAuthManager(directory');
			expect(renderAuthProvider(plan)).toContain(
				'(id, write) => withAuthIdentifier(ports, id, write)',
			);

			if (!http) {
				throw new Error('Expected generated auth');
			}

			const account = http.files['http/auth/account.ts'];

			expect(account).toContain('(account, step) => persistAuthTotp(');
			expect(account).toContain(
				'persistAcceptedTotpStep(ports.database, userId, currentSecret, consumedStep)',
			);

			if (enabled) {
				expect(account).toContain('mfa_last_totp_step: String(step)');
				expect(model.split('static $hidden = ')[1]).toContain('mfa_last_totp_step');
				for (const controller of ['AuthController', 'AuthWebController']) {
					expect(http.files[`http/controllers/${controller}.ts`]).toContain('findTotpStep(');
				}

				expect(http.files['http/controllers/AuthWebController.ts']).toContain(
					'await persistAuthTotp(_ports, pending.userId, record.mfa_secret, mfaResult.consumedTotpStep)',
				);
			}
		});
	}
}
