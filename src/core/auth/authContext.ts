import { createAsyncContextStore } from '../runtime/asyncContextStore';

type CredentialSource = 'session' | 'bearer' | 'basic' | 'guest' | null;

type AuthUser = {
	/** The account id: a positive safe integer. Any other identity is refused at sign-in. */
	id: number;
	readonly name?: string;
	readonly email?: string;
	/** Absent for a signed-in user with no membership of the request's workspace. */
	role?: string;
	/**
	 * Live account state, projected by the guard or resolver that admitted the principal from a
	 * trusted directory, never from an unverified client claim. Only `true` admits.
	 */
	isActive: boolean;
	/** The account's current credential epoch: a non-negative safe integer. */
	authVersion: number;
	/** The current credential was admitted for an account with MFA enabled. */
	mfaEnabled?: boolean;
	abilities?: readonly string[];
	tokenId?: number;
	/** The token was issued with abilities, whether or not the application still grants them. */
	tokenScoped?: boolean;
	emailVerifiedAt?: Date | string | null;
};

/** A bearer credential or API token: limited by abilities and refused where tokens are. */
function isTokenCredential(user: AuthUser | null, credentialSource: CredentialSource): boolean {
	return credentialSource === 'bearer' || user?.tokenId !== undefined;
}

const authContext = createAsyncContextStore<AuthUser | null>('@getstrata/authContext');

const credentialSourceContext = createAsyncContextStore<CredentialSource>(
	'@getstrata/credentialSource',
);

function runWithAuthUser<T>(user: AuthUser | null, callback: () => T | Promise<T>): T | Promise<T> {
	return authContext.run(user, callback);
}

/** Install both stores and return exactly what the callback returns. */
function runWithAuthContext<R>(
	user: AuthUser | null,
	credentialSource: CredentialSource,
	callback: () => R,
): R {
	// An absent source already reads as null. Explicitly shadow any inherited
	// credential, including when a nested request is anonymous.
	if (credentialSource === null && currentCredentialSource() === null) {
		return authContext.run(user, callback);
	}

	return authContext.run(user, () => credentialSourceContext.run(credentialSource, callback));
}

function currentAuthUser(): AuthUser | null {
	return authContext.getStore() ?? null;
}

function currentCredentialSource(): CredentialSource {
	return credentialSourceContext.getStore() ?? null;
}

export type { AuthUser, CredentialSource };
export {
	authContext,
	currentAuthUser,
	currentCredentialSource,
	isTokenCredential,
	runWithAuthContext,
	runWithAuthUser,
};
