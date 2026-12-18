import { AuthAccountNotFoundError } from '@getstrata/core/contracts/authUserDirectory';

import { isAuthUserActive } from './accountState';
import type { AuthUser, CredentialSource } from './authContext';

/** Authentication is required, independent of the transport enforcing it. */
class AuthenticationRequiredError extends Error {
	constructor(message = 'Unauthorized') {
		super(message);
		this.name = new.target.name;
	}
}

type AuthOutcome =
	| Readonly<{ status: 'absent'; user: null; credentialSource: null }>
	| Readonly<{ status: 'invalid'; user: null; credentialSource: CredentialSource }>
	| Readonly<{ status: 'authenticated'; user: AuthUser; credentialSource: CredentialSource }>
	| Readonly<{ status: 'error'; user: null; credentialSource: CredentialSource; error: unknown }>;

const absentAuth: AuthOutcome = Object.freeze({
	status: 'absent',
	user: null,
	credentialSource: null,
});

function invalidAuth(credentialSource: CredentialSource): AuthOutcome {
	return { status: 'invalid', user: null, credentialSource };
}

function authenticatedAuth(user: AuthUser, credentialSource: CredentialSource): AuthOutcome {
	return isAuthUserActive(user)
		? { status: 'authenticated', user, credentialSource }
		: invalidAuth(credentialSource);
}

const credentialSources: readonly CredentialSource[] = [
	null,
	'session',
	'bearer',
	'basic',
	'guest',
];

function isCredentialSource(value: unknown): value is CredentialSource {
	return credentialSources.some((source) => source === value);
}

/**
 * The non-authenticated outcomes carry no adapter-supplied principal, so every field their
 * union member declares is checked here and the adapter's object is returned unchanged.
 */
function isUnauthenticatedOutcome(value: object): value is AuthOutcome {
	const status = 'status' in value ? value.status : undefined;

	const user = 'user' in value ? value.user : undefined;

	const credentialSource = 'credentialSource' in value ? value.credentialSource : undefined;

	if (!isCredentialSource(credentialSource) || user !== null) {
		return false;
	}

	return (
		(status === 'absent' && credentialSource === null) ||
		status === 'invalid' ||
		(status === 'error' && Object.hasOwn(value, 'error'))
	);
}

/** Validate untyped/custom adapter output before composing or establishing identity. */
function validatedAuthOutcome(input: unknown): AuthOutcome {
	if (!input || typeof input !== 'object') {
		throw new TypeError('Invalid authentication outcome.');
	}

	const credentialSource = 'credentialSource' in input ? input.credentialSource : undefined;

	if (!isCredentialSource(credentialSource)) {
		throw new TypeError('Invalid credential source.');
	}

	if (isUnauthenticatedOutcome(input)) {
		return input;
	}

	const status = 'status' in input ? input.status : undefined;

	const user = 'user' in input ? input.user : undefined;

	if (status === 'authenticated' && user && typeof user === 'object' && !Array.isArray(user)) {
		const id = 'id' in user ? user.id : undefined;

		if (
			(typeof id === 'string' && id.trim().length > 0) ||
			(typeof id === 'number' && Number.isSafeInteger(id))
		) {
			// The identity is validated here and the account state by authenticatedAuth; other
			// AuthUser metadata stays adapter-owned.
			return authenticatedAuth(user as AuthUser, credentialSource);
		}
	}

	throw new TypeError('Invalid authentication outcome.');
}

function authUserFromOutcome(outcome: AuthOutcome): AuthUser | null {
	if (outcome.status === 'error') {
		throw outcome.error;
	}

	return outcome.user;
}

async function authenticateProof(
	credentialSource: CredentialSource,
	present: boolean | (() => boolean),
	resolve: () => AuthUser | null | Promise<AuthUser | null>,
): Promise<AuthOutcome> {
	try {
		if (!(typeof present === 'function' ? present() : present)) {
			return absentAuth;
		}

		const user = await resolve();

		return user ? authenticatedAuth(user, credentialSource) : invalidAuth(credentialSource);
	} catch (error) {
		if (error instanceof AuthAccountNotFoundError) {
			return invalidAuth(credentialSource);
		}

		return { status: 'error', user: null, credentialSource, error };
	}
}

export type { AuthOutcome };
export {
	AuthenticationRequiredError,
	absentAuth,
	authenticatedAuth,
	authenticateProof,
	authUserFromOutcome,
	invalidAuth,
	validatedAuthOutcome,
};
