import type { AuthUser } from '../auth/authContext';

interface AuthUserRecord {
	id: number;
	name?: string | null;
	email?: string | null;
	role: string;
	/**
	 * Required account status. Only `true` admits; a record without it, or with any other
	 * value, is refused by every sign-in and session path.
	 */
	is_active: boolean;
	/**
	 * Required credential epoch: a non-negative safe integer, advanced by every security
	 * revocation and never reset on reactivation. A record without a valid one is refused.
	 */
	auth_version: number;
	email_verified_at?: Date | string | null;
	session_valid_after?: Date | string | null;
	password?: string | null;
	mfa_enabled?: boolean;
	mfa_secret?: string | null;
	mfa_recovery_codes?: string | null;
}

/** Expected lookup miss. Operational failures must retain their original error. */
class AuthAccountNotFoundError extends Error {
	constructor() {
		super('Authentication account not found.');
		this.name = 'AuthAccountNotFoundError';
	}
}

interface AuthAccountLookup {
	/** Throw AuthAccountNotFoundError only for an expected miss; retain operational failures. */
	findByIdOrThrow(id: number): Promise<AuthUserRecord>;
}

interface AuthBearerResolver {
	/**
	 * Project the account's live state as `isActive` and `authVersion`; a principal without
	 * `isActive === true` and a valid epoch is refused.
	 */
	resolveUserFromToken(token: string): Promise<AuthUser | null>;
}

interface AuthSessionValidity {
	hasActiveBrowserSession(userId: number, issuedAt: number): Promise<boolean>;
}

interface AuthEmailLookup {
	findByEmail(email: string): Promise<AuthUserRecord | null>;
}

interface AuthCredentialVerifier {
	verifyCredentials(email: string, password: string): Promise<AuthUser | null>;
}

/** Adapter composition surface. Guards depend on the individual selected capabilities. */
interface AuthUserDirectory
	extends
		AuthAccountLookup,
		AuthBearerResolver,
		Partial<AuthSessionValidity & AuthEmailLookup & AuthCredentialVerifier> {}

export type {
	AuthAccountLookup,
	AuthBearerResolver,
	AuthCredentialVerifier,
	AuthEmailLookup,
	AuthSessionValidity,
	AuthUserDirectory,
	AuthUserRecord,
};

export { AuthAccountNotFoundError };
