import { expect, test } from 'bun:test';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import { renderHttpFiles } from '../../../packages/strata-starter/src/renderHttp.ts';
import { renderBillingModule } from '../../../packages/strata-starter/src/renderIntegrations.ts';
import { renderScimModule } from '../../../packages/strata-starter/src/renderScim.ts';
import profiles from '../../fixtures/scaffolds/auth-rendering-canonical.sha256.json';
import { boundaryCounts, httpBoundaries } from '../../helpers/authRenderingCanonical.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';
import {
	renderWorkTrackerHttp,
	renderWorkTrackerModule,
} from '../../helpers/workTracker/renderWorkTracker.ts';

/** The starter's HTTP files plus the work-tracker reference's controller, request and routes. */
function withWorkTracker(files: Record<string, string>): Record<string, string> {
	const http = renderWorkTrackerHttp();

	return {
		...files,
		...http.files,
		'routes/api.ts': `${files['routes/api.ts'] ?? ''}\n${http.api?.source ?? ''}`,
		'routes/web.ts': `${files['routes/web.ts'] ?? ''}\n${http.web?.source ?? ''}`,
	};
}

function sum(...counts: Record<string, number>[]): Record<string, number> {
	const total: Record<string, number> = {};

	for (const entry of counts) {
		for (const [key, count] of Object.entries(entry)) {
			total[key] = (total[key] ?? 0) + count;
		}
	}

	return Object.fromEntries(Object.entries(total).sort(([a], [b]) => (a < b ? -1 : 1)));
}

for (const { name, args, boundaries } of profiles) {
	test(`controller separation preserves every HTTP boundary: ${name}`, () => {
		const plan = compileStarterFeatures(fixtureLayers(parseFixtureArgs(args)));

		const files = renderHttpFiles(plan);

		// Counts captured from the aggregate auth module before the controllers were extracted.
		expect(httpBoundaries(Object.values(files).join('\n'))).toEqual(boundaryCounts(boundaries));
		for (const [path, source] of Object.entries(files)) {
			expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(source), path).not.toThrow();

			if (path.startsWith('routes/')) {
				expect(source, path).not.toMatch(/\basync\s*\(/);
			}

			if (path.includes('/controllers/')) {
				expect(source, path).toMatch(/export class \w+Controller/);
				expect(source, path).toMatch(
					/extends Account(?:Api|Web)Controller|readonly \w+: BusinessRouteHandler =/,
				);
				expect(source, path).not.toMatch(/^ {2}async (?:index|show|store|update|destroy)\(/m);
			}
		}

		expect(files['routes/index.ts']).toBeUndefined();
	});
}

test('optional integration and work controllers retain their admission and transaction declarations', () => {
	const plan = compileStarterFeatures(
		fixtureLayers(
			parseFixtureArgs([
				'--frontend=react',
				'--api-tokens',
				'--tenancy=rls',
				'--scim',
				'--billing',
				'--mfa',
				'--email-verification',
			]),
		),
	);

	const files = withWorkTracker(renderHttpFiles(plan));

	// The same starter without the optional modules renders only the auth boundaries.
	const authOnly = renderHttpFiles(
		compileStarterFeatures(
			fixtureLayers(
				parseFixtureArgs([
					'--frontend=react',
					'--api-tokens',
					'--tenancy=rls',
					'--mfa',
					'--email-verification',
				]),
			),
		),
	);

	const aggregate = [renderScimModule(plan), renderBillingModule(plan), renderWorkTrackerModule()];

	expect(httpBoundaries(Object.values(files).join('\n'))).toEqual(
		sum(httpBoundaries(Object.values(authOnly).join('\n')), httpBoundaries(aggregate.join('\n'))),
	);
	expect(files['http/requests/WorkRequest.ts']).toContain('export async function readWorkFields');
	for (const [path, source] of Object.entries(files)) {
		expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(source), path).not.toThrow();

		if (path.startsWith('routes/')) {
			expect(source).not.toMatch(/\basync\s*\(/);
		}
	}
});

test('controllers accept concrete capabilities and keep service resolution in route composition', () => {
	for (const frontend of ['api', 'react'] as const) {
		const plan = compileStarterFeatures(
			fixtureLayers(
				parseFixtureArgs([
					`--frontend=${frontend}`,
					'--api-tokens',
					'--tenancy=rls',
					'--scim',
					'--billing',
					'--mfa',
					'--email-verification',
				]),
			),
		);

		const files = withWorkTracker(renderHttpFiles(plan));

		for (const [path, source] of Object.entries(files)) {
			expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(source), path).not.toThrow();

			if (!path.includes('/controllers/')) {
				continue;
			}

			expect(source, path).not.toMatch(
				/ModuleRouteContext|\.container\.|STARTER_AUTH_SERVICES|CORE_VIEW_RENDERER_TOKEN|STARTER_BILLING_OPTIONS_TOKEN|WORK_TRACKER_OUTBOX/,
			);
		}

		expect(files['http/controllers/AuthController.ts']).toContain(
			'authServices: StarterAuthServices',
		);

		if (frontend === 'react') {
			expect(files['http/controllers/AuthWebController.ts']).toContain(
				'views: NamespacedViewRenderer',
			);
		} else {
			expect(files['http/controllers/AuthWebController.ts']).toBeUndefined();
		}

		expect(files['http/controllers/BillingController.ts']).toContain(
			'private readonly billingEnabled: boolean',
		);
		expect(files['http/controllers/WorkTrackerController.ts']).toContain(
			'private readonly publisher: WorkPublisher',
		);
		expect(files['routes/api.ts']).toContain('new BillingController(enabled, stripeSecret)');
		const web = files['routes/web.ts'] ?? '';

		expect(web.includes('new AuthWebController(authServices, views)')).toBe(frontend === 'react');
	}
});

test('single credential starters expose only their own login action', () => {
	for (const frontend of ['react', 'api']) {
		const layers = fixtureLayers(parseFixtureArgs([`--frontend=${frontend}`]));

		const files = renderHttpFiles(compileStarterFeatures(layers));

		const api = files['routes/api.ts'] ?? '';

		expect(api).toContain('"/api/v1/auth/login"');
		expect(api).not.toContain('"/api/v1/auth/tokens"');
		expect(api.includes('controller.loginWithCookie')).toBe(frontend === 'react');
		expect(api.includes('controller.loginWithToken')).toBe(frontend === 'api');
	}
});

test('combined applications route each login to its own account action', () => {
	const layers = fixtureLayers(parseFixtureArgs(['--api-tokens']));

	const files = renderHttpFiles(compileStarterFeatures(layers));

	const api = files['routes/api.ts'] ?? '';

	expect(api).toMatch(
		/"\/api\/v1\/auth\/login": \{\s*POST: kernel.route\(controller.loginWithCookie,/,
	);
	expect(api).toMatch(
		/"\/api\/v1\/auth\/tokens": \{\s*POST: kernel.route\(controller.loginWithToken,/,
	);
	expect(api).not.toContain('throttle: "login"');
	expect(files['routes/web.ts']).not.toContain('throttle: "login"');
});
