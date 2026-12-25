import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan';
import { renderHttpTest } from '../../../packages/strata-starter/src/renderTesting';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

for (const args of [
	['--frontend=api', '--tenancy=none'],
	['--frontend=react', '--api-tokens', '--tenancy=rls'],
	['--frontend=react', '--auth=cookie', '--tenancy=none'],
	['--frontend=react', '--auth=cookie', '--tenancy=rls'],
	['--frontend=api', '--tenancy=none', '--cache=redis', '--queue=redis'],
]) {
	test('HTTP test example uses the real composition for ' + args.join(' '), () => {
		const layers = fixtureLayers(parseFixtureArgs(['test-app', ...args]));

		const plan = compileStarterFeatures(layers);

		const example = renderHttpTest(plan);

		const redis = plan.decisions.redisQueue || plan.layers.cache === 'redis';

		expect(example).toContain('@getstrata/bootstrap/testing');
		expect(example).toContain(redis ? 'useApplication({ redis: true })' : 'useApplication()');
		expect(example).toContain('await app.user()');
		expect(example).toContain('.assertInvalid("email", "password")');
		expect(example.includes('const page =')).toBe(plan.decisions.serverViews);
		expect(example).not.toContain('process.env');
		expect(example).not.toContain('x-authenticated-user');
		expect(example).not.toContain('migrate: true');
	});
}
