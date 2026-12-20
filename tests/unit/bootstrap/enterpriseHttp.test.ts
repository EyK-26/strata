import { expect, test } from 'bun:test';

import type { SsoLoginOutcome } from '@getstrata/bootstrap/auth/accounts';
import { SingleSignOnController } from '@getstrata/bootstrap/auth/enterpriseHttp';
import type { BusinessRouteHandler } from '@getstrata/bootstrap/persistenceContracts';
import { AuthEvents } from '@getstrata/core/security/securityEvents';

import { authControllerPorts as ports } from '../../helpers/authControllerPorts.ts';

const oauth = { secret: 'enterprise-http-fixture-cookie-secret', production: true };

const config = {
	oauthEnabled: true,
	oauth,
	enterpriseSsoRequired: () => true,
	github: {
		clientId: 'fixture-client',
		clientSecret: 'fixture-credential',
		redirectUri: 'https://app.example.test/auth/github/callback',
		production: true,
		userAgent: 'test',
	},
};

const events = new AuthEvents({ info() {}, warn() {} });

const workflow = (outcome: SsoLoginOutcome = { status: 'denied' }) => ({
	completeSsoLogin: async () => outcome,
});

const start = new Request('https://app.example.test/auth/sso');

test('unconfigured or prohibited sign-in routes return 404 and configured SAML exposes metadata', async () => {
	const unavailable = new SingleSignOnController({ config, events, workflows: workflow() });

	for (const action of [
		unavailable.startSaml,
		unavailable.completeSaml,
		unavailable.samlMetadata,
		unavailable.startOidc,
		unavailable.completeOidc,
		unavailable.startGitHub,
		unavailable.completeGitHub,
	]) {
		expect((await action(start, ports)).status).toBe(404);
	}

	const available = new SingleSignOnController({
		config,
		events,
		workflows: workflow(),
		saml: () => ({
			stateOptions: oauth,
			provider: {
				authorizationUrl: async () => {
					throw new Error('test provider unavailable');
				},
				metadata: async () => '<EntityDescriptor/>',
				consumePost: async () => {
					throw new Error('unreachable');
				},
			},
		}),
		oidc: () => ({
			stateOptions: oauth,
			provider: {
				createAuthorization: async () => {
					throw new Error('test provider unavailable');
				},
				exchangeCode: async () => {
					throw new Error('unreachable');
				},
			},
		}),
	});

	const metadata = await available.samlMetadata(start, ports);

	expect(metadata.headers.get('content-type')).toBe('application/samlmetadata+xml');
	expect(await metadata.text()).toBe('<EntityDescriptor/>');
	expect((await available.completeSaml(start, ports)).status).toBe(403);

	for (const action of [available.startSaml, available.startOidc]) {
		const unavailableJson = await action(start, ports);

		expect(unavailableJson.status).toBe(503);
		const browser = await action(new Request(start, { headers: { accept: 'text/html' } }), ports);

		expect(browser.status).toBe(303);
		expect(browser.headers.get('location')).toBe('/login?sso_error=1');
	}
});

async function handshake(action: BusinessRouteHandler) {
	const response = await action(start, ports);

	return {
		state: new URL(response.headers.get('location') ?? '').searchParams.get('state') ?? '',
		cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '',
	};
}

test('OIDC cancellation clears browser proof and outcome errors stay generic', async () => {
	const profile = { providerUserId: 'member', email: 'member@example.test', name: 'Member' };

	for (const [outcome, status] of [
		[{ status: 'not-provisioned' }, 403],
		[{ status: 'unavailable' }, 500],
		[{ status: 'denied' }, 403],
	] as const) {
		let exchanges = 0;

		const controller = new SingleSignOnController({
			config,
			events,
			workflows: workflow(outcome),
			oidc: () => ({
				stateOptions: oauth,
				provider: {
					async createAuthorization(state = '') {
						return {
							url: `https://idp.example.test/?state=${state}`,
							handshake: { state, nonce: 'fixture-nonce', codeVerifier: 'v'.repeat(43) },
						};
					},
					exchangeCode: async () => {
						exchanges++;

						return profile;
					},
				},
			}),
		});

		const { state, cookie } = await handshake(controller.startOidc);

		const callback = (params: string) =>
			controller.completeOidc(
				new Request(`https://app.example.test/auth/oidc/callback?state=${state}${params}`, {
					headers: { cookie },
				}),
				ports,
			);

		const cancelled = await callback('&error=access_denied');

		expect(cancelled.status).toBe(400);
		expect(cancelled.headers.get('set-cookie')).toContain('Max-Age=0');
		expect(exchanges).toBe(0);
		const denied = await callback('&code=fixture-code');

		expect(denied.status).toBe(status);
		expect(await denied.text()).not.toContain(profile.email);
		expect(exchanges).toBe(1);
	}
});
