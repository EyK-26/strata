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

/**
 * A principal admits only with `isActive === true` and a valid credential epoch. Guards and
 * resolvers must project both from the account's live state; a principal from a custom guard,
 * resolver or credential verifier without them, or with values of another type, fails closed.
 */
function isAuthUserActive(user: Pick<AuthUser, 'isActive' | 'authVersion'>): boolean {
	return user.isActive === true && isValidAuthVersion(user.authVersion);
}

/** Accounts are numbered from 1; a principal under any other id is not admitted. */
function isAccountId(id: unknown): id is number {
	return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

/** A credential epoch is a non-negative safe integer. */
function isValidAuthVersion(version: unknown): version is number {
	return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0;
}

/**
 * Epochs fence stateless credentials independently of wall-clock precision. A credential
 * matches only when both it and the account carry the same valid epoch; one without an epoch,
 * or with an invalid one, never matches.
 */
function matchesAuthVersion(issued: unknown, current: unknown): boolean {
	return isValidAuthVersion(current) && isValidAuthVersion(issued) && issued === current;
}

export { isAccountActive, isAccountId, isAuthUserActive, isValidAuthVersion, matchesAuthVersion };
