import { expect, test } from 'bun:test';

import { SingleSignOnController } from '#bootstrap/auth/enterpriseHttp';
import { SamlServiceProvider } from '#core/auth/saml/samlServiceProvider';
import { AuthEvents } from '#core/security/securityEvents';

import { authControllerPorts as ports } from '../../helpers/authControllerPorts.ts';
import { InMemorySamlAssertionReplayStore } from '../../helpers/inMemorySamlReplayStore';
import { createMemorySamlRequestCache } from '../../helpers/inMemorySamlRequestCache';
import { createSignedSamlResponse, samlFixtureRequestId } from '../../helpers/samlFixture.ts';

test('package SAML ACS binds a fresh signed assertion to the initiating browser', async () => {
	const assertion = await createSignedSamlResponse({ email: 'attacker@example.test' });

	const provider = new SamlServiceProvider({
		idpSsoUrl: 'https://idp.example.test/login',
		idpCert: assertion.cert,
		idpIssuer: 'https://idp.example.test/metadata',
		spEntityId: 'https://sp.example.test/metadata',
		acsUrl: 'https://app.example.test/auth/saml/acs',
		replayStore: new InMemorySamlAssertionReplayStore(),
		requestCache: createMemorySamlRequestCache(),
	});

	let consumes = 0;

	const stateOptions = { secret: 'package-saml-browser-state-secret', production: true };

	const controller = new SingleSignOnController({
		events: new AuthEvents({ info() {}, warn() {} }),
		workflows: {
			completeSsoLogin: async (_ports, _request, profile) => ({
				status: 'signed-in',
				response: new Response(`signed in ${profile.email}`),
			}),
		},
		config: {
			oauthEnabled: false,
			enterpriseSsoRequired: () => false,
			oauth: stateOptions,
			github: {
				clientId: '',
				clientSecret: '',
				redirectUri: '',
				production: true,
				userAgent: 'test',
			},
		},
		saml: () => ({
			stateOptions,
			provider: {
				authorizationUrl: (state) => provider.authorizationUrl(state),
				metadata: () => provider.metadata(),
				consumePost: (...args) => {
					consumes++;

					return provider.consumePost(...args);
				},
			},
		}),
	});

	const initiate = () =>
		controller.startSaml(new Request('https://app.example.test/auth/saml'), ports);

	const attackerStart = await initiate();

	const otherStart = await initiate();

	const target = attackerStart.headers.get('location') ?? '';

	const state = new URL(target).searchParams.get('RelayState') ?? '';

	const response = await createSignedSamlResponse({
		...assertion,
		requestId: samlFixtureRequestId(target),
	});

	const post = (cookie: string) =>
		controller.completeSaml(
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
	expect(await replay.json()).toEqual({ code: 'bad_request', error: 'Invalid SAML response.' });
	expect(consumes).toBe(2);
});
