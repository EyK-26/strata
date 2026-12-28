import { ValidationError } from '#core/errors/http';
import { FormRequest, type FormRequestClass } from '#core/http/formRequest';
import { rule } from '#core/validation/rules';

import { newPasswordRule, optionalPasswordProofRule, passwordProofRule } from './accountPassword';

const emailField = [rule.required(), rule.string(), rule.maxLength(254), rule.email()] as const;

const nameField = [rule.required(), rule.string(), rule.maxLength(200)] as const;

const loginRules = {
	email: emailField,
	password: [passwordProofRule],
	mfa_code: [rule.string(), rule.maxLength(128)],
} as const;

const tokenRules = {
	token_name: [rule.string(), rule.minLength(1), rule.maxLength(80), rule.pattern(/^[^\p{Cc}]+$/u)],
	abilities: [],
	expires_in_days: [],
} as const;

const tokenAbility = /^[\w][\w.:-]{0,99}$/;

const maximumTokenAbilities = 64;

const LoginCredentialsRequest = FormRequest.rules(loginRules);

const newPasswordFields = { password: [newPasswordRule] } as const;

const RegisterCredentialsRequest = FormRequest.rules({
	name: nameField,
	email: emailField,
	...newPasswordFields,
});

const ResetPasswordRequest = FormRequest.rules(newPasswordFields);

const ForgotPasswordRequest = FormRequest.rules({ email: emailField });

const TokenRequestBase = FormRequest.rules({ ...loginRules, ...tokenRules });

class TokenCredentialsRequest extends TokenRequestBase {
	static override get schema() {
		return {
			allOf: [
				TokenRequestBase.schema ?? {},
				{
					properties: {
						abilities: {
							type: 'array',
							maxItems: maximumTokenAbilities,
							items: { type: 'string', pattern: tokenAbility.source },
						},
						expires_in_days: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
					},
				},
			],
		};
	}
}

const revokeField = [
	rule.string(),
	rule.pattern(/^(?:device:[a-f0-9]{32}|token:[1-9]\d{0,9})$/),
] as const;

const CookieCredentialRequest = FormRequest.rules({
	password: [optionalPasswordProofRule],
	revoke: revokeField,
});

const BearerCredentialRequest = FormRequest.rules({
	password: [passwordProofRule],
	revoke: revokeField,
});

const AccountNameRequest = FormRequest.rules({ name: nameField });

type AccountRequest =
	| 'login'
	| 'register'
	| 'forgotPassword'
	| 'token'
	| 'credentialsCookie'
	| 'credentialsBearer'
	| 'resetPassword'
	| 'changeName'
	| 'changeEmail'
	| 'changePassword';

const ChangeEmailBody = FormRequest.rules({
	current_password: [passwordProofRule],
	email: [rule.required(), rule.string()],
});

/** The workflow checks the address after it normalizes it; the schema names the format. */
class ChangeEmailRequest extends ChangeEmailBody {
	static override get schema() {
		return {
			allOf: [ChangeEmailBody.schema ?? {}, { properties: { email: rule.email().schema } }],
		};
	}
}

const ChangePasswordRequest = FormRequest.rules({
	current_password: [passwordProofRule],
	password: [newPasswordRule],
});

export const accountRequestContracts: Readonly<
	Record<AccountRequest, Pick<FormRequestClass, 'schema'>>
> = Object.freeze({
	login: LoginCredentialsRequest,
	register: RegisterCredentialsRequest,
	forgotPassword: ForgotPasswordRequest,
	token: TokenCredentialsRequest,
	credentialsCookie: CookieCredentialRequest,
	credentialsBearer: BearerCredentialRequest,
	// Reset checks the shared policy after admission and records denied attempts in the workflow.
	resetPassword: ResetPasswordRequest,
	changeName: AccountNameRequest,
	changeEmail: ChangeEmailRequest,
	changePassword: ChangePasswordRequest,
});

export function parseAccountName(payload: unknown) {
	return new AccountNameRequest().validatePayload(payload);
}

export function parseChangeEmail(payload: unknown) {
	return new ChangeEmailRequest().validatePayload(payload);
}

export function parseChangePassword(payload: unknown) {
	return new ChangePasswordRequest().validatePayload(payload);
}

export function parseLoginCredentials(payload: unknown) {
	const body = new LoginCredentialsRequest().validatePayload(payload);

	return {
		email: body.email.toLowerCase(),
		password: body.password,
		mfa_code: body.mfa_code,
	};
}

/** Omitted abilities issue an identity-only credential. Never infer a wildcard. */
export function parseTokenCredentials(payload: unknown) {
	const {
		email,
		password,
		mfa_code,
		token_name,
		abilities = [],
		expires_in_days,
	} = new TokenCredentialsRequest().validatePayload(payload);

	if (!Array.isArray(abilities) || abilities.length > maximumTokenAbilities) {
		throw new ValidationError('Expected an array of up to 64 token abilities.');
	}

	const requested = new Set<string>();

	for (const item of abilities) {
		if (typeof item !== 'string' || !tokenAbility.test(item)) {
			throw new ValidationError('Expected a named token ability.');
		}

		requested.add(item);
	}

	if (
		expires_in_days !== undefined &&
		(typeof expires_in_days !== 'number' ||
			!Number.isSafeInteger(expires_in_days) ||
			expires_in_days < 1)
	) {
		throw new ValidationError('Expected a positive whole number of days for token expiry.');
	}

	return {
		email: email.toLowerCase(),
		password,
		mfa_code,
		tokenName: token_name ?? 'api',
		abilities: [...requested],
		...(expires_in_days === undefined ? {} : { expiresInDays: expires_in_days }),
	};
}

export function grantTokenAbilities(requested: readonly string[], granted: readonly string[]) {
	if (!granted.includes('*') && requested.some((ability) => !granted.includes(ability))) {
		throw new ValidationError('Requested token abilities are unavailable.');
	}

	return requested;
}

export function parseCredentialManagement(payload: unknown, allowConfirmation = false) {
	const RequestClass = allowConfirmation ? CookieCredentialRequest : BearerCredentialRequest;

	const { password, revoke } = new RequestClass().validatePayload(payload);

	return {
		password,
		device: revoke?.startsWith('device:') ? revoke.slice(7) : undefined,
		tokenId: revoke?.startsWith('token:') ? Number(revoke.slice(6)) : undefined,
	};
}

export function parseRegisterCredentials(payload: unknown) {
	const body = new RegisterCredentialsRequest().validatePayload(payload);

	return {
		name: body.name,
		email: String(body.email).toLowerCase(),
		password: body.password,
	};
}

export function parseForgotPasswordEmail(payload: unknown) {
	const body = new ForgotPasswordRequest().validatePayload(payload);

	return String(body.email).toLowerCase();
}
