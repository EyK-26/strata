import { describe, expect, test } from 'bun:test';

import { createMfaEnrollment } from '#bootstrap/auth/mfaEnrollment';
import { CookieSessionStore } from '#bootstrap/web/session';
import { clearIntendedUrlCookie, createIntendedUrlCookie } from '#core/auth/intendedUrlCookie';
import { createPasswordConfirmCookie } from '#core/auth/passwordConfirmCookie';
import { clearPendingMfaCookie, createPendingMfaCookie } from '#core/auth/pendingMfaCookie';
import { clearSessionCookie } from '#core/auth/sessionCookie';
import { ValidationError } from '#core/errors/http';
import { createCsrfTokenCookie } from '#core/http/csrfToken';
import { createFlashCookie, withFlashClear } from '#core/http/flashSession';
import { formFailureResponse, readFormState } from '#core/http/formState';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import {
	clearOAuthPkceCookie,
	clearOidcPkceCookie,
	clearSamlStateCookie,
	createSamlStateCookie,
	sealOAuthPkceCookie,
	sealOidcPkceCookie,
} from '#core/security/oauthState';

const secret = 'cookie-text-secret-of-at-least-32-characters';

const state = 'a'.repeat(48);

/** The variable part of a value is written as `*`; everything else is compared as it is. */
const masked = (cookie: string) => cookie.replace(/=[^;]+;/u, '=*;');

async function formCookies(production: boolean): Promise<readonly string[]> {
	const flash = { cookieName: 'shop_flash', secret, production };

	const forms = { flash, acceptsOrigin: () => true };

	const error = new ValidationError('Refused.');

	const page = 'https://shop.test/notes';

	const post = new Request(page, { method: 'POST', headers: { referer: page } });

	const refused = await runWithRequestMeta(
		{
			forms,
			transport: {
				refusedPost: {
					error,
					posted: { verb: 'POST', action: '/notes' },
					errors: { title: ['Required.'] },
					old: {},
					user: null,
					workspace: null,
				},
			},
		} as never,
		() => formFailureResponse(error, post),
	);

	const set = refused?.headers.get('set-cookie') ?? '';

	const read = await runWithRequestMeta({ forms } as never, () =>
		readFormState(new Request(page, { headers: { cookie: set.split(';')[0] ?? '' } })),
	);

	return [masked(set), read?.consume ?? ''];
}

function sessionStoreCookies(production: boolean): readonly string[] {
	const store = new CookieSessionStore({
		selected: {} as never,
		policy: {} as never,
		secret,
		production,
		workspaces: false,
		cookieName: 'shop_session',
	});

	return [masked(store.cookieHeader('session-id')), store.clearCookieHeader()];
}

function mfaSetupCookie(production: boolean): string {
	const enrollment = createMfaEnrollment(
		{
			config: {
				passwordConfirmation: { cookieName: 'shop_confirm', production },
			},
		} as never,
		{ user: {} } as never,
		{} as never,
		{} as never,
		{} as never,
	);

	return enrollment.discardMfaProposal();
}

async function cookies(production: boolean): Promise<Record<string, readonly string[]>> {
	const pkce = { secret, production };

	const verifier = 'v'.repeat(43);

	const intended = { cookieName: 'shop_intended', ttlSeconds: 600, production };

	const pending = { secret, cookieName: 'shop_mfa', production };

	const saml = createSamlStateCookie(pkce);

	return {
		intendedUrl: [
			createIntendedUrlCookie('/orders?page=2', intended) ?? '',
			clearIntendedUrlCookie(intended),
		],
		session: [
			...sessionStoreCookies(production),
			clearSessionCookie({ cookieName: 'shop_session', production }),
		],
		pendingMfa: [masked(createPendingMfaCookie(1, 0, pending)), clearPendingMfaCookie(pending)],
		passwordConfirm: [
			masked(
				createPasswordConfirmCookie(1, 0, {
					secret,
					cookieName: 'shop_confirm',
					ttlSeconds: 900,
					production,
				}),
			),
		],
		flash: [
			masked(
				createFlashCookie(
					{ level: 'success', message: 'Saved.' },
					{ cookieName: 'shop_flash', secret, production },
				),
			),
			...withFlashClear(new Response(), {
				cookieName: 'shop_flash',
				secret,
				production,
			}).headers.getSetCookie(),
		],
		form: await formCookies(production),
		csrf: [masked(createCsrfTokenCookie({ secret, cookieName: 'shop_csrf', production }).cookie)],
		mfaSetup: [mfaSetupCookie(production)],
		saml: [
			masked(saml.cookie).replace(saml.state, '*'),
			clearSamlStateCookie(state, pkce)?.replace(state, '*') ?? '',
		],
		pkce: [
			masked(sealOidcPkceCookie({ state: 's', nonce: 'n', codeVerifier: verifier }, pkce)),
			clearOidcPkceCookie(pkce),
			masked(sealOAuthPkceCookie({ state: 's', codeVerifier: verifier }, pkce)),
			clearOAuthPkceCookie(pkce),
		],
	};
}

const lax = 'Path=/; HttpOnly; SameSite=Lax';

const none = 'Path=/; HttpOnly; SameSite=None';

describe('the text of every cookie the framework writes', () => {
	test('in production: the __Host- name and Secure', async () => {
		const end = '; Secure';

		expect(await cookies(true)).toEqual({
			intendedUrl: [
				`__Host-shop_intended=%2Forders%3Fpage%3D2; ${lax}; Max-Age=600${end}`,
				`__Host-shop_intended=; ${lax}; Max-Age=0${end}`,
			],
			session: [
				`__Host-shop_session=*; ${lax}; Max-Age=1209600${end}`,
				`__Host-shop_session=; ${lax}; Max-Age=0${end}`,
				`__Host-shop_session=; ${lax}; Max-Age=0${end}`,
			],
			pendingMfa: [
				`__Host-shop_mfa=*; ${lax}; Max-Age=600${end}`,
				`__Host-shop_mfa=; ${lax}; Max-Age=0${end}`,
			],
			passwordConfirm: [`__Host-shop_confirm=*; ${lax}; Max-Age=900${end}`],
			flash: [
				`__Host-shop_flash=*; ${lax}; Max-Age=60${end}`,
				`__Host-shop_flash=; ${lax}; Max-Age=0${end}`,
			],
			form: [
				`__Host-shop_flash_form=*; ${lax}; Max-Age=60${end}`,
				`__Host-shop_flash_form=; ${lax}; Max-Age=0${end}`,
			],
			csrf: [`__Host-shop_csrf=*; ${lax}; Max-Age=3600${end}`],
			mfaSetup: [`__Host-shop_confirm_mfa_setup=; ${lax}; Max-Age=0${end}`],
			saml: [
				`__Host-saml_state_*=*; ${none}; Max-Age=600${end}`,
				`__Host-saml_state_*=; ${none}; Max-Age=0${end}`,
			],
			pkce: [
				`__Host-oidc_pkce=*; ${lax}; Max-Age=600${end}`,
				`__Host-oidc_pkce=; ${lax}; Max-Age=0${end}`,
				`__Host-oauth_pkce=*; ${lax}; Max-Age=600${end}`,
				`__Host-oauth_pkce=; ${lax}; Max-Age=0${end}`,
			],
		});
	});

	test('elsewhere: the plain name, and Secure only where SameSite=None needs it', async () => {
		expect(await cookies(false)).toEqual({
			intendedUrl: [
				`shop_intended=%2Forders%3Fpage%3D2; ${lax}; Max-Age=600`,
				`shop_intended=; ${lax}; Max-Age=0`,
			],
			session: [
				`shop_session=*; ${lax}; Max-Age=1209600`,
				`shop_session=; ${lax}; Max-Age=0`,
				`shop_session=; ${lax}; Max-Age=0`,
			],
			pendingMfa: [`shop_mfa=*; ${lax}; Max-Age=600`, `shop_mfa=; ${lax}; Max-Age=0`],
			passwordConfirm: [`shop_confirm=*; ${lax}; Max-Age=900`],
			flash: [`shop_flash=*; ${lax}; Max-Age=60`, `shop_flash=; ${lax}; Max-Age=0`],
			form: [`shop_flash_form=*; ${lax}; Max-Age=60`, `shop_flash_form=; ${lax}; Max-Age=0`],
			csrf: [`shop_csrf=*; ${lax}; Max-Age=3600`],
			mfaSetup: [`shop_confirm_mfa_setup=; ${lax}; Max-Age=0`],
			saml: [
				`saml_state_*=*; ${none}; Max-Age=600; Secure`,
				`saml_state_*=; ${none}; Max-Age=0; Secure`,
			],
			pkce: [
				`oidc_pkce=*; ${lax}; Max-Age=600`,
				`oidc_pkce=; ${lax}; Max-Age=0`,
				`oauth_pkce=*; ${lax}; Max-Age=600`,
				`oauth_pkce=; ${lax}; Max-Age=0`,
			],
		});
	});
});
