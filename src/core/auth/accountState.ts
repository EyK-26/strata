import type { AuthUserRecord } from '../contracts/authUserDirectory';

import type { AuthUser } from './authContext';

/**
 * A directory record admits only with `is_active === true` and a valid credential epoch. The
 * type requires both, but a custom directory is checked at runtime: a record without them, or
 * with values of another type, fails closed.
 */
function isAccountActive(record: Pick<AuthUserRecord, 'is_active' | 'auth_version'>): boolean {
	return record.is_active === true && isValidAuthVersion(record.auth_version);
}

/** Custom/token directories must project current account state into their principal. */
function isAuthUserActive(user: AuthUser): boolean {
	return user.isActive === undefined || user.isActive === true;
}

/** A credential epoch is a non-negative safe integer. */
function isValidAuthVersion(version: unknown): version is number {
	return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0;
}

/**
 * Epochs fence stateless credentials independently of wall-clock precision. `current` is
 * undefined only for a principal whose resolver projects no epoch; directory records always
 * carry one, and isAccountActive refuses a record without a valid one before this runs.
 */
function matchesAuthVersion(issued: unknown, current: number | undefined): boolean {
	if (current === undefined) {
		return true;
	}

	return isValidAuthVersion(current) && isValidAuthVersion(issued) && issued === current;
}

export { isAccountActive, isAuthUserActive, isValidAuthVersion, matchesAuthVersion };
