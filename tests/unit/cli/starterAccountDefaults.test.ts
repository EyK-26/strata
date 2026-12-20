import { expect, test } from 'bun:test';

import { renderApiAuthRoutes } from '../../../packages/strata-starter/src/auth/renderApiRoutes.ts';
import { createAuthRenderingContext } from '../../../packages/strata-starter/src/auth/renderingContext.ts';
import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import { renderStarterSchemaMigration } from '../../../packages/strata-starter/src/renderMigrations.ts';
import { renderUserModel } from '../../../packages/strata-starter/src/renderModels.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

for (const frontend of ['react', 'api']) {
	test(`generated ${frontend} account routes keep identity and workspace enrollment separate`, () => {
		const args = [
			`--frontend=${frontend}`,
			`--auth=${frontend === 'api' ? 'token' : 'cookie-token'}`,
			'--tenancy=rls',
			'--registration',
		];

		const plan = compileStarterFeatures(fixtureLayers(parseFixtureArgs(args)));

		const routes = renderApiAuthRoutes(createAuthRenderingContext(plan));

		expect(renderStarterSchemaMigration(plan)).not.toContain('strata_initial_membership');
		expect(renderUserModel(plan)).toContain('static $fillable = ["name"] as const;');
		expect(routes).toMatch(
			/controller\.logoutBearer, \{ identity: true, workspace: "account", token: "identity"/,
		);
		expect(routes.includes('"/api/v1/auth/csrf"')).toBe(frontend === 'react');
	});
}
