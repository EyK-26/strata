import { expect, test } from 'bun:test';

import {
	enterpriseFailureResponse,
	recordEnterpriseFailure,
} from '@getstrata/bootstrap/auth/accounts';
import {
	InMemorySamlAssertionReplayStore,
	SamlServiceProvider,
} from '@getstrata/core/auth/saml/samlServiceProvider';
import * as stateHelpers from '@getstrata/core/security/oauthState';
import { AuthEvents } from '@getstrata/core/security/securityEvents';

import { renderApiAuthRoutes } from '../../../packages/strata-starter/src/auth/renderApiRoutes.ts';
import { createAuthRenderingContext } from '../../../packages/strata-starter/src/auth/renderingContext.ts';
import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';
import { createSignedSamlResponse, samlFixtureRequestId } from '../../helpers/samlFixture.ts';

test('generated SAML ACS binds a fresh signed assertion to the initiating browser', async () => {
	const assertion = await createSignedSamlResponse({ email: 'attacker@example.test' });

	const provider = new SamlServiceProvider({
		idpSsoUrl: 'https://idp.example.test/login',
		idpCert: assertion.cert,
		idpIssuer: 'https://idp.example.test/metadata',
		spEntityId: 'https://sp.example.test/metadata',
		acsUrl: 'https://app.example.test/auth/saml/acs',
		replayStore: new InMemorySamlAssertionReplayStore(),
	});

	const source = renderApiAuthRoutes(
		createAuthRenderingContext(
			compileStarterFeatures(layersFromFlags(parseCreateStrataArgs(['--oauth-github', '--saml']))),
		),
	);

	const start = source.indexOf('"/auth/saml":');

	const end = source.indexOf('"/auth/github":', start);

	if (start < 0 || end < 0) {
		throw new Error('Generated SAML route boundaries are missing.');
	}

	const javascript = new Bun.Transpiler({ loader: 'ts' }).transformSync(
		`function getRoutes() { return { ${source.slice(start, end)} }; }`,
	);

	let consumes = 0;

	const declarations: Record<string, unknown>[] = [];

	const routes = new Function(
		'kernel',
		'authServices',
		'createSamlStateCookie',
		'verifySamlState',
		'clearSamlStateCookie',
		'enterpriseFailureResponse',
		'recordEnterpriseFailure',
		'ssoLoginResponse',
		`${javascript}\nreturn getRoutes();`,
	)(
		{
			route: (handler: unknown, options: Record<string, unknown> = {}) => {
				declarations.push(options);

				return handler;
			},
		},
		{
			events: new AuthEvents({ info() {}, warn() {} }),
			workflows: {
				completeSsoLogin: async (
					_ports: unknown,
					_request: unknown,
					profile: { email: string },
				) => ({
					status: 'signed-in',
					response: new Response(`signed in ${profile.email}`),
				}),
			},
			config: {
				samlEnabled: true,
				enterpriseLoginAllowed: () => true,
				oauth: { secret: 'generated-saml-browser-state-secret', production: true },
			},
			saml: () => ({
				authorizationUrl: (state: string) => provider.authorizationUrl(state),
				consumePost: (...args: Parameters<SamlServiceProvider['consumePost']>) => {
					consumes++;

					return provider.consumePost(...args);
				},
			}),
		},
		stateHelpers.createSamlStateCookie,
		stateHelpers.verifySamlState,
		stateHelpers.clearSamlStateCookie,
		enterpriseFailureResponse,
		recordEnterpriseFailure,
		(outcome: { response: Response }) => outcome.response,
	) as {
		'/auth/saml': { GET: (request: Request, ports: object) => Promise<Response> };
		'/auth/saml/acs': { POST: (request: Request, ports: object) => Promise<Response> };
	};

	expect(declarations).toEqual([{}, {}, { identity: true, csrf: 'exempt' }]);
	const ports = { established: { tenant: { id: 1 } } };

	const initiate = () =>
		routes['/auth/saml'].GET(new Request('https://app.example.test/auth/saml'), ports);

	const attackerStart = await initiate();

	const otherStart = await initiate();

	const target = attackerStart.headers.get('location') ?? '';

	const state = new URL(target).searchParams.get('RelayState') ?? '';

	const response = await createSignedSamlResponse({
		...assertion,
		requestId: samlFixtureRequestId(target),
	});

	const post = (cookie: string) =>
		routes['/auth/saml/acs'].POST(
			new Request('https://app.example.test/auth/saml/acs', {
				method: 'POST',
				headers: { origin: 'https://idp.example.test', cookie },
				body: new URLSearchParams({ SAMLResponse: response.responseB64, RelayState: state }),
			}),
			ports,
		);

	for (const cookie of ['', otherStart.headers.get('set-cookie')?.split(';')[0] ?? '']) {
		const denied = await post(cookie);

		expect(denied.status).toBe(403);
		expect(consumes).toBe(0);
		expect(denied.headers.get('set-cookie')).toBeNull();
	}

	const cookie = attackerStart.headers.get('set-cookie') ?? '';

	expect(cookie.startsWith(`__Host-saml_state_${state}=`)).toBe(true);
	expect(cookie).toContain('HttpOnly; SameSite=None; Max-Age=600; Secure');
	const accepted = await post(cookie.split(';')[0] ?? '');

	expect(accepted.status).toBe(200);
	expect(await accepted.text()).toBe('signed in attacker@example.test');
	expect(accepted.headers.get('set-cookie')).toContain(`__Host-saml_state_${state}=;`);
	expect(accepted.headers.get('set-cookie')).toContain('Max-Age=0');
	const replay = await post(cookie.split(';')[0] ?? '');

	expect(replay.status).toBe(400);
	expect(replay.headers.get('set-cookie')).toContain(`__Host-saml_state_${state}=;`);
	expect(await replay.json()).toEqual({ error: 'Invalid SAML response.' });
	expect(consumes).toBe(2);
});
