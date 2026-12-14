import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan';
import { renderHttpTest } from '../../../packages/strata-starter/src/renderTesting';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

for (const args of [
	['--frontend=api', '--auth=headers', '--tenancy=none'],
	['--frontend=api', '--auth=jwt', '--tenancy=none'],
	['--frontend=react', '--auth=cookie', '--tenancy=none'],
	['--frontend=react', '--auth=cookie', '--tenancy=rls'],
]) {
	test('HTTP test example uses the real composition for ' + args.join(' '), () => {
		const layers = fixtureLayers(parseFixtureArgs(['test-app', ...args]));

		const plan = compileStarterFeatures(layers);

		const example = renderHttpTest(plan);

		expect(example).toContain('@getstrata/bootstrap/testing');
		expect(example).toContain('createApp({ environment, migrate: false })');
		expect(example).toContain('await app.stop()');
		expect(example).toContain('TEST_DATABASE_URL');
		expect(example).toContain(`testEnvironment(process.env, { rls: ${plan.decisions.rls} })`);
		expect(example).not.toContain('...process.env');
		expect(example.includes('const page =')).toBe(plan.decisions.serverViews);
		expect(example.includes('browser.withCsrf()')).toBe(plan.decisions.users);
		expect(example.includes('TEST_OPERATIONS_DATABASE_URL')).toBe(plan.decisions.rls);

		if (plan.decisions.jwt && !plan.decisions.cookie && !plan.decisions.token) {
			expect(example).toContain('postJson("/api/auth/token", {})');
		}

		expect(example).not.toContain('x-authenticated-user');
		expect(example).not.toContain('migrate: true');
	});
}
