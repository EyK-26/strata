import { expect, test } from 'bun:test';

import { selectAuthImports } from '../../../packages/strata-starter/src/auth/renderHttpImports.ts';
import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	renderAuthModule,
	renderSiteModule,
} from '../../../packages/strata-starter/src/renderAuthFlows.ts';
import { renderHttpFiles } from '../../../packages/strata-starter/src/renderHttp.ts';
import { renderBillingModule } from '../../../packages/strata-starter/src/renderIntegrations.ts';
import { renderScimModule } from '../../../packages/strata-starter/src/renderScim.ts';
import { renderWorkTrackerModule } from '../../../packages/strata-starter/src/renderWorkTracker.ts';
import profiles from '../../fixtures/scaffolds/auth-rendering-canonical.sha256.json';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

function controllerAction(source: string, method: string): string {
	const start = `  readonly ${method}: BusinessRouteHandler =`;

	const action = source.split(start)[1] ?? '';

	return action.split(/^ {2}readonly \w+: BusinessRouteHandler =/m)[0] ?? '';
}

function boundaries(source: string): string[] {
	// Compare the number of guarded handlers and the effective policies preserved by extraction.
	const calls = source.match(/\bkernel\.route\s*\(/g) ?? [];

	const policies =
		source.match(
			/\b(?:identity|passwordConfirm|signed|admin):\s*true|\bcsrf:\s*["']exempt["']|\b(?:auth|surface|throttle):\s*["'](?:guest|required|verified|public-read|web|api|login|register)["']|\bkernel\.scimThrottle\(/g,
		) ?? [];

	expect(source).not.toMatch(/\bkernel\.wrap\w*\(/);

	return [...calls, ...policies].map((entry) => entry.replace(/\s+/g, '')).sort();
}

for (const { name, args } of profiles) {
	test(`controller separation preserves every HTTP boundary: ${name}`, () => {
		const plan = compileStarterFeatures(fixtureLayers(parseFixtureArgs(args)));

		const files = renderHttpFiles(plan);

		const aggregate = [
			renderAuthModule(plan) ?? '',
			...(plan.decisions.serverViews ? [renderSiteModule(plan)] : []),
		].join('\n');

		expect(boundaries(Object.values(files).join('\n'))).toEqual(boundaries(aggregate));
		for (const [path, source] of Object.entries(files)) {
			expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(source), path).not.toThrow();

			if (/\/Auth(?:Web)?Controller\.ts$/.test(path)) {
				const signup = controllerAction(source, 'register');

				const check = signup.indexOf('if (existing)');

				expect(signup.match(/\bhashPassword\(/g) ?? [], path).toHaveLength(1);
				expect(signup, path).toContain('const hashed = await hashPassword(password);');
				expect(check, path).toBeGreaterThan(signup.indexOf('hashPassword('));
				expect(signup, path).toContain('password: hashed');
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
				'--auth=cookie-token-jwt',
				'--tenancy=rls',
				'--scim',
				'--billing',
				'--mfa',
				'--email-verification',
			]),
		),
		'work-tracker',
	);

	const files = renderHttpFiles(plan);

	const aggregate = [
		renderAuthModule(plan),
		renderSiteModule(plan),
		renderScimModule(plan),
		renderBillingModule(plan),
		renderWorkTrackerModule(),
	].join('\n');

	expect(boundaries(Object.values(files).join('\n'))).toEqual(boundaries(aggregate));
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
					'--auth=cookie-token-jwt',
					'--tenancy=rls',
					'--scim',
					'--billing',
					'--mfa',
					'--email-verification',
				]),
			),
			'work-tracker',
		);

		const files = renderHttpFiles(plan);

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
	expect(session).toContain('sessionAuth.signIn(');
	expect(session).not.toContain('model(ApiToken)');
	expect(token).toContain('model(ApiToken)');
	expect(token).not.toContain('sessionAuth.signIn(');
	expect(token).not.toContain('set-cookie');
});

test('generated credential checks share admission without a route-local login wrapper', () => {
	const plan = compileStarterFeatures(
		fixtureLayers(
			parseFixtureArgs([
				'--frontend=react',
				'--auth=cookie-token-jwt',
				'--mfa',
				'--email-verification',
			]),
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
				['loginWithCookie', 'runWithLoginUser'],
				['loginWithToken', 'runWithLoginUser'],
				['loginWithJwt', 'runWithLoginUser'],
				['forgotPassword', 'requestPasswordReset'],
				['sendVerification', 'issueSignedAuthMail'],
				['resetPassword', 'completeSignedPasswordReset'],
				['confirmPassword', 'verifyPassword'],
				['enrollMfa', 'findTotpStep'],
			],
		],
		[
			'http/controllers/AuthWebController.ts',
			[
				['login', 'runWithLoginUser'],
				['completeMfaChallenge', 'completePasswordLogin'],
				['forgotPassword', 'requestPasswordReset'],
				['sendVerification', 'issueSignedAuthMail'],
				['resetPassword', 'completeSignedPasswordReset'],
				['confirmPassword', 'verifyPassword'],
				['enrollMfa', 'findTotpStep'],
			],
		],
	] as const) {
		const source = files[file] ?? '';

		for (const [method, operation] of methods) {
			const action = controllerAction(source, method);

			expect(action, method).toContain('if (refused)');

			if (operation === 'requestPasswordReset') {
				expect(action.match(/requestPasswordReset\(/g), method).toHaveLength(1);
				expect(files['http/auth/account.ts']).toContain(
					'await services.credentialAdmission(request, email, undefined, "recovery-request")',
				);
				continue;
			}

			if (operation === 'issueSignedAuthMail') {
				expect(action.match(/issueSignedAuthMail\(/g), method).toHaveLength(1);
				expect(action).toContain('authServices, request, ');
				expect(files['http/auth/account.ts']).toContain('admit: services.credentialAdmission');
				expect(action).not.toContain('credentialAdmission(');
				continue;
			}

			expect(action, method).toMatch(
				new RegExp(
					`(?:reserveCredential\\(authServices, request|credentialAdmission\\(request),[\\s\\S]*${operation}(?:\\?\\.)?\\(`,
				),
			);
			expect(action.match(/(?:credentialAdmission|reserveCredential)\(/g), method).toHaveLength(1);
		}
	}

	expect(files['routes/api.ts']).not.toContain('throttle: "login"');
	expect(files['routes/web.ts']).not.toContain('throttle: "login"');
});

test('auth import selection rejects unrecognized syntax instead of dropping a dependency', () => {
	expect(() => selectAuthImports(['import * as auth from "./auth";'], new Set(['auth']))).toThrow(
		'Unsupported auth import declaration',
	);
});
