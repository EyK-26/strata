import { createHash } from 'node:crypto';

import { privateJsonResponse } from '@getstrata/core/http/response';
import type { AuthEvents } from '@getstrata/core/security/securityEvents';

export type EnterpriseMechanism = 'oidc' | 'saml';

/** Compute the exact immutable binding installed by account provisioning and operator linking. */
export function enterpriseIdentityBinding(
	workspaceId: number,
	mechanism: EnterpriseMechanism,
	providerScope: string,
	subject: string,
) {
	if (
		!Number.isSafeInteger(workspaceId) ||
		workspaceId < 1 ||
		(mechanism !== 'oidc' && mechanism !== 'saml') ||
		!providerScope.trim() ||
		!subject.trim() ||
		subject.length > 255
	) {
		throw new TypeError(
			'An enterprise identity requires a workspace, verified provider scope, and stable subject.',
		);
	}

	const providerKey = createHash('sha256')
		.update(JSON.stringify([mechanism, providerScope]))
		.digest('hex');

	const bindingKey = `sso:${createHash('sha256')
		.update(JSON.stringify([workspaceId, providerKey, subject]))
		.digest('hex')}`;

	return { bindingKey, providerKey };
}

export function enterpriseCallbackHost(callback: string, production: boolean) {
	const url = new URL(callback);

	const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

	if (
		(url.protocol !== 'https:' && (production || !loopback || url.protocol !== 'http:')) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw new TypeError(
			'Enterprise callbacks require HTTPS or a loopback HTTP address in development.',
		);
	}

	return url.host;
}

export function enterpriseFailureResponse(
	request: Request,
	status: number,
	message: string,
): Response {
	return request.headers.get('accept')?.toLowerCase().includes('text/html')
		? new Response(null, {
				status: 303,
				headers: { location: '/login?sso_error=1', 'cache-control': 'no-store' },
			})
		: privateJsonResponse({ error: message }, { status });
}

/** Never include provider messages, claims, codes, URLs, or assertions in logs. */
export function recordEnterpriseFailure(
	events: AuthEvents,
	mechanism: EnterpriseMechanism,
	phase: 'start' | 'state' | 'cancel' | 'response',
	cause?: unknown,
) {
	const message = cause instanceof Error ? cause.message : '';

	let reason: NonNullable<Parameters<AuthEvents['record']>[3]>;

	switch (phase) {
		case 'start':
			reason = 'provider-unavailable';
			break;
		case 'state':
			reason = 'browser-state';
			break;
		case 'cancel':
			reason = 'provider-cancelled';
			break;
		case 'response':
			if (/InResponseTo|replay detected/u.test(message)) {
				reason = 'request-correlation';
			} else if (/signature|signed user profile|ID token algorithm|signing keys/iu.test(message)) {
				reason = 'provider-signature';
			} else if (/email address|email is not verified|stable subject/u.test(message)) {
				reason = 'provider-profile';
			} else if (
				/issuer|audience|authorized party|access token hash|nonce|expired|time is invalid|not yet valid|bearer recipient|destination|subject qualifier/iu.test(
					message,
				)
			) {
				reason = 'provider-claims';
			} else {
				reason = 'provider-response';
			}
	}
	events.record('login', phase === 'start' ? 'unavailable' : 'denied', mechanism, reason);
}
