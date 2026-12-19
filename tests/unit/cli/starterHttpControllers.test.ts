import { expect, test } from 'bun:test';

import { renderAuthHttpImports } from '../../../packages/strata-starter/src/auth/renderHttpImports.ts';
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

function controllerAction(source: string, method: string): string {
	const start = `  readonly ${method}: BusinessRouteHandler =`;

	const action = source.split(start)[1] ?? '';

	return action.split(/^ {2}readonly \w+: BusinessRouteHandler =/m)[0] ?? '';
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

			if (/\/Auth(?:Web)?Controller\.ts$/.test(path)) {
				const signup = controllerAction(source, 'register');

				// The workflow checks the address, hashes and stays neutral; the action maps input.
				expect(signup.match(/\bworkflows\.register\(/g) ?? [], path).toHaveLength(1);
				expect(signup, path).not.toMatch(/\bhashPassword\(|\bif \(existing\)/);
			}

			if (path.startsWith('routes/')) {
				expect(source, path).not.toMatch(/\basync\s*\(/);
			}

			if (path.includes('/controllers/')) {
				expect(source, path).toMatch(/export class \w+Controller/);
				expect(source, path).toMatch(/readonly \w+: BusinessRouteHandler =/);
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
			'private readonly authServices: StarterAuthServices',
		);

		if (frontend === 'react') {
			expect(files['http/controllers/AuthWebController.ts']).toContain(
				'private readonly views: NamespacedViewRenderer',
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

test('combined applications issue one credential per login route', () => {
	const layers = fixtureLayers(parseFixtureArgs(['--api-tokens']));

	const files = renderHttpFiles(compileStarterFeatures(layers));

	const api = files['routes/api.ts'] ?? '';

	const controller = files['http/controllers/AuthController.ts'] ?? '';

	const session = controllerAction(controller, 'loginWithCookie');

	const token = controllerAction(controller, 'loginWithToken');

	expect(api).toContain('"/api/v1/auth/login"');
	expect(api).toContain('"/api/v1/auth/tokens"');
	expect(session).toContain('authServices.workflows.signIn(');
	expect(session).not.toContain('issueToken(');
	expect(token).toContain('authServices.workflows.issueToken(');
	expect(token).not.toContain('signIn(');
	expect(token).not.toContain('set-cookie');
});

test('generated credential actions return the workflow refusal without a route-local admission', () => {
	const plan = compileStarterFeatures(
		fixtureLayers(
			parseFixtureArgs(['--frontend=react', '--api-tokens', '--mfa', '--email-verification']),
		),
	);

	const files = renderHttpFiles(plan);

	const web = files['http/controllers/AuthWebController.ts'] ?? '';

	expect(web).toContain('signInBrowser');
	expect(web).not.toContain('sessionUser');

	for (const [file, methods] of [
		[
			'http/controllers/AuthController.ts',
			[
				['loginWithCookie', 'signIn'],
				['loginWithToken', 'issueToken'],
				['forgotPassword', 'requestPasswordReset'],
				['sendVerification', 'sendVerification'],
				['resetPassword', 'resetPassword'],
				['confirmPassword', 'confirmPassword'],
				['enrollMfa', 'enrollMfa'],
				['manageCredentials', 'manageCredentials'],
			],
		],
		[
			'http/controllers/AuthWebController.ts',
			[
				['login', 'signInBrowser'],
				['completeMfaChallenge', 'completeMfaChallenge'],
				['forgotPassword', 'requestPasswordReset'],
				['sendVerification', 'sendVerification'],
				['resetPassword', 'resetPassword'],
				['confirmPassword', 'confirmPassword'],
				['enrollMfa', 'enrollMfa'],
			],
		],
	] as const) {
		const source = files[file] ?? '';

		for (const [method, workflow] of methods) {
			const action = controllerAction(source, method);

			// Admission runs once, inside the workflow; a refusal is its response unchanged.
			expect(
				action.match(new RegExp(`authServices\\.workflows\\.${workflow}\\(`, 'g')),
				method,
			).toHaveLength(1);
			expect(action, method).toMatch(
				/\breturn outcome\.response;|"refused" \? outcome\.response :/,
			);
			expect(action, method).not.toMatch(/credentialAdmission|reserveCredential/);
		}
	}

	expect(files['routes/api.ts']).not.toContain('throttle: "login"');
	expect(files['routes/web.ts']).not.toContain('throttle: "login"');
});

test('controller imports name every catalogued binding the controller uses and nothing else', () => {
	expect(
		renderAuthHttpImports(
			'const route = { required: true, handler: controller.changeWorkspaceMember }; const fields = await parseFormBody(request); throw new ConflictError("UnauthorizedError parseJsonBody");',
		),
	).toBe(
		[
			'import { parseFormBody } from "@getstrata/bootstrap/web/forms";',
			'import { ConflictError } from "@getstrata/core/errors/http";',
			'',
		].join('\n'),
	);
	expect(renderAuthHttpImports('const handler: BusinessRouteHandler = run;')).toBe(
		'import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";\n',
	);
});
