import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import { renderHttpFiles } from '../../../packages/strata-starter/src/renderHttp.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';
import { renderWorkTrackerHttp } from '../../helpers/workTracker/renderWorkTracker.ts';

test('rendered routes and controllers parse and keep service resolution in constructors', () => {
	for (const frontend of ['api', 'react'] as const) {
		const plan = compileStarterFeatures(
			fixtureLayers(parseFixtureArgs([`--frontend=${frontend}`, '--tenancy=rls'])),
		);

		const files = { ...renderHttpFiles(plan), ...renderWorkTrackerHttp().files };

		for (const [path, source] of Object.entries(files)) {
			expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(source), path).not.toThrow();

			if (path.startsWith('routes/')) {
				expect(source, path).not.toMatch(/\basync\s*\(/);
			}

			if (path.includes('/controllers/')) {
				expect(source, path).toMatch(/export class \w+Controller/);
				expect(source, path).not.toMatch(
					/ModuleRouteContext|\.container\.|CORE_VIEW_RENDERER_TOKEN|STARTER_BILLING_OPTIONS_TOKEN|APPLICATION_OUTBOX/,
				);
			}
		}

		// Account routes and controllers are the framework's.
		expect(Object.values(files).join('\n')).not.toContain('/api/v1/auth/');
		expect(Object.keys(files)).not.toContain('http/controllers/AuthController.ts');
	}
});
