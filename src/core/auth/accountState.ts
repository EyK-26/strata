import type { AuthUserRecord } from '../contracts/authUserDirectory';

import type { AuthUser } from './authContext';

/** Absence preserves legacy directories; an explicit non-true value fails closed. */
function isAccountActive(record: Pick<AuthUserRecord, 'is_active'>): boolean {
	return record.is_active === undefined || record.is_active === true;
}

/** Custom/token directories must project current account state into their principal. */
function isAuthUserActive(user: AuthUser): boolean {
	return user.isActive === undefined || user.isActive === true;
}

/** A credential epoch is a non-negative safe integer. */
function isValidAuthVersion(version: unknown): version is number {
	return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0;
}

/** Opt-in epochs fence stateless credentials independently of wall-clock precision. */
function matchesAuthVersion(issued: unknown, current: number | undefined): boolean {
	if (current === undefined) {
		return true;
	}

	return isValidAuthVersion(current) && isValidAuthVersion(issued) && issued === current;
}

export { isAccountActive, isAuthUserActive, isValidAuthVersion, matchesAuthVersion };
