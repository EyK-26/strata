import { envFlagOnUnlessFalse } from '../runtime/appEnv';

import type { AuthUser } from './authContext';

/** On unless `FEATURE_EMAIL_VERIFICATION` is explicitly `"false"`. */
function isEmailVerificationRequired(env: Readonly<Record<string, string | undefined>>): boolean {
	return envFlagOnUnlessFalse(env.FEATURE_EMAIL_VERIFICATION);
}

/** Missing, undefined, or null means unverified. */
function hasVerifiedEmail(user: AuthUser): boolean {
	return user.emailVerifiedAt != null;
}

export { hasVerifiedEmail, isEmailVerificationRequired };
