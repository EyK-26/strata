import type { OidcProvider } from '#core/auth/oauth/oidcProvider';
import { GitHubOAuthProvider } from '#core/auth/oauth/providers';
import type { SamlServiceProvider } from '#core/auth/saml/samlServiceProvider';
import { refusalResponse } from '#core/http/response';
import { frameworkText } from '#core/language/language';
import type { FrameworkText } from '#core/language/translate';
import {
	clearOAuthPkceCookie,
	clearOidcPkceCookie,
	clearSamlStateCookie,
	createOAuthState,
	createSamlStateCookie,
	type OAuthStateOptions,
	readOAuthPkceCookie,
	readOidcPkceCookie,
	sealOAuthPkceCookie,
	sealOidcPkceCookie,
	verifySamlState,
	verifySignedOAuthStateValue,
} from '#core/security/oauthState';

import type { BusinessRouteHandler } from '../persistenceContracts';

import type { AccountFlows, AccountRequestPorts, SsoLoginOutcome } from './accountFlows';
import type { AccountRuntime } from './accounts';
import { enterpriseFailureResponse, recordEnterpriseFailure } from './enterpriseIdentity';

const about = (text: FrameworkText, provider: string) => frameworkText(text, { provider });

function ssoLoginResponse(outcome: SsoLoginOutcome, label: string, request?: Request): Response {
	const failure = (status: number, error: string) =>
		request ? enterpriseFailureResponse(request, status, error) : refusalResponse(status, error);

	switch (outcome.status) {
		case 'not-provisioned':
			return failure(403, about(':provider user is not provisioned.', label));
		case 'unavailable':
			return failure(500, 'Sign-in did not complete. Try again or contact your administrator.');
		case 'denied':
			return failure(403, 'Account unavailable.');
		default:
			return outcome.response;
	}
}

interface SelectedProvider<Provider> {
	readonly provider: Provider;
	readonly stateOptions: OAuthStateOptions;
}

interface SingleSignOnServices {
	readonly config: Pick<
		AccountRuntime,
		'oauthEnabled' | 'github' | 'oauth' | 'enterpriseSsoRequired'
	>;
	readonly events: Parameters<typeof recordEnterpriseFailure>[0];
	readonly workflows: Pick<AccountFlows, 'completeSsoLogin'>;
	readonly oidc?: (
		request: Request,
		workspaceId: number,
	) => SelectedProvider<Pick<OidcProvider, 'createAuthorization' | 'exchangeCode'>> | undefined;
	readonly saml?: (
		request: Request,
		ports: AccountRequestPorts,
	) =>
		| SelectedProvider<Pick<SamlServiceProvider, 'authorizationUrl' | 'consumePost' | 'metadata'>>
		| undefined;
}

/** OAuth and SAML HTTP endpoints backed by the application's selected identity providers. */
export class SingleSignOnController {
	private readonly github: GitHubOAuthProvider | undefined;

	constructor(private readonly authServices: SingleSignOnServices) {
		const { oauthEnabled, github } = authServices.config;

		this.github =
			oauthEnabled && github.clientId && github.clientSecret
				? new GitHubOAuthProvider(github)
				: undefined;
	}

	readonly startSaml: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const connection = authServices.saml?.(request, ports);

		if (!connection) {
			return refusalResponse(404, 'Not Found');
		}

		const { provider, stateOptions } = connection;

		const issued = createSamlStateCookie(stateOptions);

		try {
			const url = await provider.authorizationUrl(issued.state);

			return new Response(null, {
				status: 302,
				headers: { location: url, 'set-cookie': issued.cookie, 'cache-control': 'no-store' },
			});
		} catch (error) {
			recordEnterpriseFailure(authServices.events, 'saml', 'start', error);

			return enterpriseFailureResponse(
				request,
				503,
				about(':provider sign-in is unavailable.', 'SAML'),
			);
		}
	};

	readonly samlMetadata: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const connection = authServices.saml?.(request, ports);

		if (!connection) {
			return refusalResponse(404, 'Not Found');
		}

		const { provider } = connection;

		const metadata = await provider.metadata();

		return new Response(metadata, { headers: { 'content-type': 'application/samlmetadata+xml' } });
	};

	readonly completeSaml: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const connection = authServices.saml?.(request, ports);

		if (!connection) {
			return refusalResponse(404, 'Not Found');
		}

		const { provider, stateOptions } = connection;

		const form = await request.formData().catch(() => null);

		const samlResponse = form?.get('SAMLResponse');

		const relayState = form?.get('RelayState');

		if (typeof relayState !== 'string' || !verifySamlState(request, relayState, stateOptions)) {
			recordEnterpriseFailure(authServices.events, 'saml', 'state');

			return enterpriseFailureResponse(request, 403, about('Invalid :provider state.', 'SAML'));
		}

		const withClearedState = (response: Response) => {
			const cleared = clearSamlStateCookie(relayState, stateOptions);

			if (cleared) {
				response.headers.append('set-cookie', cleared);
			}

			return response;
		};

		const profile = await provider
			.consumePost(typeof samlResponse === 'string' ? samlResponse : '', relayState)
			.catch((error: unknown) => {
				recordEnterpriseFailure(authServices.events, 'saml', 'response', error);

				return null;
			});

		if (!profile) {
			return withClearedState(
				enterpriseFailureResponse(request, 400, about('Invalid :provider response.', 'SAML')),
			);
		}

		const login = ssoLoginResponse(
			await authServices.workflows.completeSsoLogin(ports, request, profile, 'saml'),
			'SAML',
			request,
		);

		return withClearedState(login);
	};

	readonly startGitHub: BusinessRouteHandler = (_request, ports) => {
		const { authServices, github } = this;

		if (!github || authServices.config.enterpriseSsoRequired(ports.established.workspace.id)) {
			return refusalResponse(404, 'Not Found');
		}

		const issued = createOAuthState(authServices.config.oauth);

		const { url, codeVerifier } = github.createAuthorization(issued.state);

		return new Response(null, {
			status: 302,
			headers: {
				location: url,
				'set-cookie': sealOAuthPkceCookie(
					{ state: issued.state, codeVerifier },
					authServices.config.oauth,
				),
			},
		});
	};

	readonly completeGitHub: BusinessRouteHandler = async (request, ports) => {
		const { authServices, github } = this;

		if (!github || authServices.config.enterpriseSsoRequired(ports.established.workspace.id)) {
			return refusalResponse(404, 'Not Found');
		}

		const url = new URL(request.url);

		const code = url.searchParams.get('code');

		const state = url.searchParams.get('state');

		const pkce = readOAuthPkceCookie(request, state, authServices.config.oauth);

		if (!code || !verifySignedOAuthStateValue(state ?? '', authServices.config.oauth) || !pkce) {
			const denied = refusalResponse(403, about('Invalid :provider state.', 'GitHub'));

			denied.headers.append('set-cookie', clearOAuthPkceCookie(authServices.config.oauth));

			return denied;
		}

		const profile = await github.exchangeCode(code, undefined, pkce).catch(() => null);

		if (!profile) {
			const failed = refusalResponse(400, about('Invalid :provider response.', 'GitHub'));

			failed.headers.append('set-cookie', clearOAuthPkceCookie(authServices.config.oauth));

			return failed;
		}

		const login = ssoLoginResponse(
			await authServices.workflows.completeSsoLogin(ports, request, profile, 'github'),
			'GitHub',
		);

		login.headers.append('set-cookie', clearOAuthPkceCookie(authServices.config.oauth));

		return login;
	};

	readonly startOidc: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const connection = authServices.oidc?.(request, ports.established.workspace.id);

		if (!connection) {
			return refusalResponse(404, 'Not Found');
		}

		const { provider, stateOptions } = connection;

		const issued = createOAuthState(stateOptions);

		const authorization = await provider
			.createAuthorization(issued.state)
			.catch((error: unknown) => {
				recordEnterpriseFailure(authServices.events, 'oidc', 'start', error);

				return null;
			});

		if (!authorization) {
			return enterpriseFailureResponse(
				request,
				503,
				about(':provider sign-in is unavailable.', 'OIDC'),
			);
		}

		const { url, handshake } = authorization;

		const redirect = new Response(null, { status: 302, headers: { location: url } });

		redirect.headers.append(
			'set-cookie',
			sealOidcPkceCookie(
				{ state: issued.state, nonce: handshake.nonce, codeVerifier: handshake.codeVerifier },
				stateOptions,
			),
		);

		return redirect;
	};

	readonly completeOidc: BusinessRouteHandler = async (request, ports) => {
		const { authServices } = this;

		const connection = authServices.oidc?.(request, ports.established.workspace.id);

		if (!connection) {
			return refusalResponse(404, 'Not Found');
		}

		const { provider, stateOptions } = connection;

		const url = new URL(request.url);

		const code = url.searchParams.get('code');

		const state = url.searchParams.get('state');

		const pkce = readOidcPkceCookie(request, state, stateOptions);

		if (!verifySignedOAuthStateValue(state ?? '', stateOptions) || !pkce) {
			recordEnterpriseFailure(authServices.events, 'oidc', 'state');
			const denied = enterpriseFailureResponse(
				request,
				403,
				about('Invalid :provider state.', 'OIDC'),
			);

			denied.headers.append('set-cookie', clearOidcPkceCookie(stateOptions));

			return denied;
		}

		if (url.searchParams.has('error') || !code) {
			recordEnterpriseFailure(
				authServices.events,
				'oidc',
				url.searchParams.has('error') ? 'cancel' : 'response',
			);
			const refused = enterpriseFailureResponse(
				request,
				400,
				'Sign-in did not complete. Try again or contact your administrator.',
			);

			refused.headers.append('set-cookie', clearOidcPkceCookie(stateOptions));

			return refused;
		}

		const profile = await provider.exchangeCode(code, undefined, pkce).catch((error: unknown) => {
			recordEnterpriseFailure(authServices.events, 'oidc', 'response', error);

			return null;
		});

		if (!profile) {
			const failed = enterpriseFailureResponse(
				request,
				400,
				about('Invalid :provider response.', 'OIDC'),
			);

			failed.headers.append('set-cookie', clearOidcPkceCookie(stateOptions));

			return failed;
		}

		const login = ssoLoginResponse(
			await authServices.workflows.completeSsoLogin(ports, request, profile, 'oidc'),
			'OIDC',
			request,
		);

		login.headers.append('set-cookie', clearOidcPkceCookie(stateOptions));

		return login;
	};
}
