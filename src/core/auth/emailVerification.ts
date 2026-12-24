import type { AuthUser } from './authContext';

/** Missing, undefined, or null means unverified. */
function hasVerifiedEmail(user: AuthUser): boolean {
	return user.emailVerifiedAt != null;
}

export { hasVerifiedEmail };
