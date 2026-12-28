/** The JSON refusals that more than one account route gives: one status, code and text each. */
import { refusalResponse } from '#core/http/response';
import { fieldTexts } from '#core/language/language';
import type { FrameworkText } from '#core/language/translate';

import type { PasswordLoginDenial } from './accountFlows';

const LOGIN_DENIALS = {
	invalid_credentials: [422, 'These credentials do not match our records.'],
	account_inactive: [422, 'This account is not active.'],
	mfa_required: [401, 'A code from your authenticator is required.'],
	mfa_invalid: [422, 'That authentication code is not valid.'],
} as const satisfies Record<PasswordLoginDenial['error'], readonly [number, FrameworkText]>;

export function loginDenied(error: PasswordLoginDenial['error']): Response {
	const [status, message] = LOGIN_DENIALS[error];

	return refusalResponse(status, message, error);
}

/** A password given to prove the account is wrong: said at the field that carried it. */
export function wrongPassword(field: 'password' | 'current_password'): Response {
	const [status, message] = LOGIN_DENIALS.invalid_credentials;

	return refusalResponse(
		status,
		message,
		'invalid_credentials',
		undefined,
		fieldTexts({ [field]: [message] }),
	);
}

export function confirmationRequired(): Response {
	return refusalResponse(423, 'Password confirmation required.');
}

export function emailUnverified(): Response {
	return refusalResponse(403, 'Your email address is not verified.', 'email_unverified');
}

/** The route does not serve the kind of credential the request presented. */
export function unsupportedCredential(): Response {
	return refusalResponse(403, 'Unsupported credential.', 'credential_not_supported');
}
