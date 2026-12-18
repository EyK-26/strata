import { createHash, randomBytes } from 'node:crypto';

import { safeFetch } from '../../security/safeFetch';

import { createOidcClient, type OidcClient, type OidcNetworkPolicy } from './oidcIdToken';
import type { OAuthProfile, OAuthProvider } from './types';

interface OidcProviderOptions {
	name: string;
	issuer: string;
	clientId: string;
	clientSecret: string;
	redirectUri: string;
	scopes?: readonly string[];
	networkPolicy?: OidcNetworkPolicy;
	/** Allowed clock skew on ID token exp, nbf and iat; defaults to 60 seconds. */
	clockToleranceSeconds?: number;
}

interface OidcHandshake {
	state: string;
	nonce: string;
	codeVerifier: string;
}

interface OidcTokenResponse {
	readonly access_token?: string;
	readonly id_token?: string;
}

/** Keep the two string tokens the code flow uses; any other member type is treated as absent. */
function oidcTokenResponse(body: unknown): OidcTokenResponse {
	if (typeof body !== 'object' || body === null) {
		return {};
	}

	const accessToken = 'access_token' in body ? body.access_token : undefined;

	const idToken = 'id_token' in body ? body.id_token : undefined;

	return {
		...(typeof accessToken === 'string' ? { access_token: accessToken } : {}),
		...(typeof idToken === 'string' ? { id_token: idToken } : {}),
	};
}

function base64Url(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString('base64url');
}

function createOidcHandshake(): OidcHandshake {
	return {
		state: randomBytes(24).toString('hex'),
		nonce: randomBytes(24).toString('hex'),
		codeVerifier: base64Url(randomBytes(32)),
	};
}

function codeChallenge(verifier: string): string {
	return createHash('sha256').update(verifier).digest('base64url');
}

class OidcProvider implements OAuthProvider {
	readonly name: string;

	private readonly options: OidcProviderOptions;
	private readonly client: OidcClient;
	/**
	 * Owns the discovery and JWKS caches (one hour), so build one provider per application and
	 * reuse it across requests.
	 */
	constructor(options: OidcProviderOptions) {
		const { clockToleranceSeconds } = options;

		if (
			clockToleranceSeconds !== undefined &&
			(!Number.isFinite(clockToleranceSeconds) || clockToleranceSeconds < 0)
		) {
			throw new TypeError('OIDC clock tolerance must be a non-negative number of seconds.');
		}

		this.options = Object.freeze({
			...options,
			scopes: options.scopes && Object.freeze([...options.scopes]),
		});
		this.name = options.name;
		this.client = createOidcClient(options.networkPolicy);
	}

	getAuthorizationUrl(_state: string, _redirectUri = this.options.redirectUri): string {
		throw new Error(
			'OidcProvider.getAuthorizationUrl cannot complete PKCE. Use createAuthorization() and pass the handshake to exchangeCode().',
		);
	}

	async createAuthorization(
		state = createOidcHandshake().state,
		redirectUri = this.options.redirectUri,
	): Promise<{ url: string; handshake: OidcHandshake }> {
		const discovery = await this.client.loadDiscovery(this.options.issuer);

		const handshake = { ...createOidcHandshake(), state };

		return {
			url: this.buildAuthorizationUrl(
				state,
				handshake,
				redirectUri,
				discovery.authorization_endpoint,
			),
			handshake,
		};
	}

	private buildAuthorizationUrl(
		state: string,
		handshake: OidcHandshake,
		redirectUri: string,
		authorizationEndpoint: string,
	): string {
		const params = new URLSearchParams({
			client_id: this.options.clientId,
			redirect_uri: redirectUri,
			response_type: 'code',
			scope: (this.options.scopes ?? ['openid', 'email', 'profile']).join(' '),
			state,
			nonce: handshake.nonce,
			code_challenge: codeChallenge(handshake.codeVerifier),
			code_challenge_method: 'S256',
		});

		return `${authorizationEndpoint}?${params.toString()}`;
	}

	async exchangeCode(
		code: string,
		redirectUri = this.options.redirectUri,
		handshake?: Pick<OidcHandshake, 'nonce' | 'codeVerifier'>,
	): Promise<OAuthProfile> {
		if (!handshake?.nonce?.trim() || !handshake.codeVerifier?.trim()) {
			throw new Error(
				'OIDC token exchange requires the PKCE handshake from createAuthorization().',
			);
		}

		const discovery = await this.client.loadDiscovery(this.options.issuer);

		const body = new URLSearchParams({
			grant_type: 'authorization_code',
			code,
			redirect_uri: redirectUri,
			client_id: this.options.clientId,
			client_secret: this.options.clientSecret,
			code_verifier: handshake.codeVerifier,
		});

		const tokenEndpoint = discovery.token_endpoint;

		const tokenResponse = await safeFetch(
			tokenEndpoint,
			{
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body,
			},
			this.client.fetchOptions(tokenEndpoint),
		);

		const tokenBody = oidcTokenResponse(await tokenResponse.json());

		if (!tokenBody.access_token) {
			throw new Error('OIDC token exchange failed.');
		}

		if (!tokenBody.id_token) {
			throw new Error('OIDC token exchange did not return an ID token.');
		}

		const payload = await this.client.verifyIdToken(tokenBody.id_token, {
			issuer: this.options.issuer,
			clientId: this.options.clientId,
			nonce: handshake.nonce,
			jwksUri: discovery.jwks_uri,
			accessToken: tokenBody.access_token,
			clockToleranceSeconds: this.options.clockToleranceSeconds,
		});

		if (typeof payload.email !== 'string' || !payload.email.trim()) {
			throw new Error('OIDC ID token did not include an email address.');
		}

		if (payload.email_verified !== true) {
			throw new Error('OIDC ID token email is not verified.');
		}

		return {
			providerUserId: String(payload.sub),
			email: payload.email,
			name: typeof payload.name === 'string' && payload.name ? payload.name : String(payload.sub),
		};
	}
}

export type { OidcHandshake, OidcProviderOptions };
export { createOidcHandshake, OidcProvider };
