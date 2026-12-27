import { expect, test } from 'bun:test';

import { decide } from '../../../packages/create-strata/src/decisions.ts';
import { parseFlags } from '../../../packages/create-strata/src/flags.ts';
import { renderHttpTest } from '../../../packages/create-strata/src/renderTesting';

for (const args of [
	['--frontend=api', '--tenancy=none'],
	['--frontend=react', '--api-tokens', '--tenancy=rls'],
	['--frontend=react', '--tenancy=none'],
	['--frontend=react', '--tenancy=rls'],
	['--frontend=api', '--tenancy=none', '--cache=redis', '--queue=redis'],
]) {
	test('HTTP test example uses the real composition for ' + args.join(' '), () => {
		const flags = parseFlags(['test-app', ...args]);

		const plan = decide(flags);

		const example = renderHttpTest(plan);

		const redis = plan.redisQueue || plan.redisCache;

		expect(example).toContain('@getstrata/framework/testing');
		expect(example).toContain(redis ? 'useApplication({ redis: true })' : 'useApplication()');
		expect(example).toContain('await app.user()');
		expect(example).toContain('.assertInvalid("email", "password")');
		expect(example.includes('const page =')).toBe(plan.react);
		expect(example).not.toContain('process.env');
		expect(example).not.toContain('x-authenticated-user');
		expect(example).not.toContain('migrate: true');
	});
}
