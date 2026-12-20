import { createHash, randomBytes } from 'node:crypto';

import { safeFetch } from '../../security/safeFetch';

import {
	createOidcClient,
	isOidcIdTokenAlgorithm,
	type OidcClient,
	type OidcIdTokenAlgorithm,
	type OidcNetworkPolicy,
} from './oidcIdToken';
import type { OAuthProfile, OAuthProvider } from './types';

type OidcTokenAuthMethod = 'client_secret_post' | 'client_secret_basic';

function isOidcTokenAuthMethod(value: unknown): value is OidcTokenAuthMethod {
	return value === 'client_secret_post' || value === 'client_secret_basic';
}

interface OidcProviderOptions {
	name: string;
	issuer: string;
	clientId: string;
	clientSecret: string;
	redirectUri: string;
	scopes?: readonly string[];
	idTokenAlgorithm?: OidcIdTokenAlgorithm;
	tokenAuthMethod?: OidcTokenAuthMethod;
	emailClaim?: string;
	emailVerifiedClaim?: string;
	/** Only for providers that guarantee the configured email claim and omit verification. */
	trustProviderEmail?: boolean;
	identityNamespace?: string;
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

function oidcIdentityScope(
	options: Pick<OidcProviderOptions, 'issuer' | 'clientId' | 'identityNamespace'>,
): string {
	return JSON.stringify([options.issuer, options.clientId, options.identityNamespace ?? '']);
}

class OidcProvider implements OAuthProvider {
	readonly name: string;

	private readonly options: OidcProviderOptions;
	private readonly client: OidcClient;
	/**
	 * Owns the discovery and JWKS caches (one hour), so build one provider per connection and
	 * reuse it across requests.
	 */
	constructor(options: OidcProviderOptions) {
		const { clockToleranceSeconds } = options;

		if (options.tokenAuthMethod !== undefined && !isOidcTokenAuthMethod(options.tokenAuthMethod)) {
			throw new TypeError(
				'OIDC token endpoint authentication must be client_secret_post or client_secret_basic.',
			);
		}

		if (
			options.idTokenAlgorithm !== undefined &&
			!isOidcIdTokenAlgorithm(options.idTokenAlgorithm)
		) {
			throw new TypeError('OIDC ID token algorithm must be RS256, PS256, or ES256.');
		}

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

	/** OIDC RP-Initiated Logout for providers that accept client_id without an ID token hint. */
	async endSessionUrl(): Promise<string | undefined> {
		const discovery = await this.client.loadDiscovery(this.options.issuer);

		if (!discovery.end_session_endpoint) {
			return undefined;
		}

		const endpoint = new URL(discovery.end_session_endpoint);

		const issuer = new URL(discovery.issuer);

		const authorize = new URL(discovery.authorization_endpoint);

		if (
			(endpoint.origin !== issuer.origin && endpoint.origin !== authorize.origin) ||
			(endpoint.protocol !== 'https:' && endpoint.origin !== issuer.origin) ||
			endpoint.username ||
			endpoint.password ||
			endpoint.hash
		) {
			return undefined;
		}

		endpoint.searchParams.set('client_id', this.options.clientId);
		endpoint.searchParams.set(
			'post_logout_redirect_uri',
			new URL('/login', this.options.redirectUri).href,
		);

		return endpoint.href;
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
			code_verifier: handshake.codeVerifier,
		});

		const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded' });

		if (this.options.tokenAuthMethod === 'client_secret_basic') {
			const encode = (value: string) =>
				new URLSearchParams({ value }).toString().slice('value='.length);

			const credentials = `${encode(this.options.clientId)}:${encode(this.options.clientSecret)}`;

			headers.set('authorization', `Basic ${Buffer.from(credentials).toString('base64')}`);
		} else {
			body.set('client_id', this.options.clientId);
			body.set('client_secret', this.options.clientSecret);
		}

		const tokenEndpoint = discovery.token_endpoint;

		const tokenResponse = await safeFetch(
			tokenEndpoint,
			{
				method: 'POST',
				headers,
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
			algorithm: this.options.idTokenAlgorithm,
		});

		const email = payload[this.options.emailClaim ?? 'email'];

		const verified = payload[this.options.emailVerifiedClaim ?? 'email_verified'];

		if (typeof email !== 'string' || !email.trim()) {
			throw new Error('OIDC ID token did not include an email address.');
		}

		if (
			verified !== true &&
			!(verified === undefined && this.options.trustProviderEmail === true)
		) {
			throw new Error('OIDC ID token email is not verified.');
		}

		return {
			providerUserId: String(payload.sub),
			providerScope: oidcIdentityScope(this.options),
			email,
			name: typeof payload.name === 'string' && payload.name ? payload.name : String(payload.sub),
		};
	}
}

export type { OidcHandshake, OidcProviderOptions };
export {
	createOidcHandshake,
	isOidcIdTokenAlgorithm,
	isOidcTokenAuthMethod,
	oidcIdentityScope,
	OidcProvider,
};
