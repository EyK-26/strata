import { hkdfSync } from 'node:crypto';

type Purpose =
	| 'session'
	| 'password-confirm'
	| 'pending-mfa'
	| 'flash'
	| 'cookie'
	| 'form'
	| 'csrf'
	| 'signed-url'
	| 'oauth-state'
	| 'saml-state'
	| 'oidc-pkce'
	| 'oauth-pkce'
	| 'mfa-enrollment';

/** Derive independent 256-bit keys even where an application shares one master secret. */
function purposeKey(secret: string, purpose: Purpose): Buffer {
	return Buffer.from(hkdfSync('sha256', secret, 'strata.http.v1', purpose, 32));
}

/** Host cookies must use Secure, Path=/ and no Domain attribute on both set and clear. */
function browserCookieName(name: string, production: boolean): string {
	return production && !name.startsWith('__Host-') ? `__Host-${name}` : name;
}

export type { Purpose };
export { browserCookieName, purposeKey };
