import { expect, test } from 'bun:test';

import { decide } from '../../../packages/create-strata/src/decisions.ts';
import { parseFlags } from '../../../packages/create-strata/src/flags.ts';
import { renderHttpFiles } from '../../../packages/create-strata/src/renderHttp.ts';
import { renderWorkTrackerHttp } from '../../helpers/workTracker/renderWorkTracker.ts';

test('rendered routes and controllers parse and keep service resolution in constructors', () => {
	for (const frontend of ['api', 'react'] as const) {
		const plan = decide(parseFlags([`--frontend=${frontend}`, '--tenancy=rls']));

		const files = { ...renderHttpFiles(plan), ...renderWorkTrackerHttp().files };

		for (const [path, source] of Object.entries(files)) {
			expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(source), path).not.toThrow();

			if (path.startsWith('routes/')) {
				expect(source, path).not.toMatch(/\basync\s*\(/);
			}

			if (path.includes('/controllers/')) {
				expect(source, path).toMatch(/export class \w+Controller/);
				expect(source, path).not.toMatch(
					/ModuleRouteContext|\.container\.|CORE_VIEW_RENDERER_TOKEN|STARTER_BILLING_OPTIONS_TOKEN|OUTBOX_TOKEN/,
				);
			}
		}

		// Account routes and controllers are the framework's.
		expect(Object.values(files).join('\n')).not.toContain('/api/v1/auth/');
	}
});
