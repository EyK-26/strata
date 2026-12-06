const BCRYPT_COST = 12;

/**
 * Bcrypt hash of a discarded random secret at {@link BCRYPT_COST}. Verifying against it
 * costs the same as a real check, so a missing account is indistinguishable by timing.
 */
const UNMATCHABLE_PASSWORD_HASH = '$2b$12$kR78U2NfUlsWjoMbk4q/7.LtEmC1V94a6Y0hQAlqj1ZfND2pxANkW';

async function hashPassword(password: string): Promise<string> {
	return await Bun.password.hash(password, {
		algorithm: 'bcrypt',
		cost: BCRYPT_COST,
	});
}

async function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
	return await Bun.password.verify(password, passwordHash);
}

/**
 * Verifies a login attempt against an account's stored hash, which may be absent
 * because the account does not exist or has no password. The same hashing work is
 * performed either way, so response time does not reveal which accounts exist.
 */
async function verifyAccountPassword(
	password: string,
	storedHash: string | null | undefined,
): Promise<boolean> {
	if (!storedHash) {
		await verifyPassword(password, UNMATCHABLE_PASSWORD_HASH);

		return false;
	}

	return await verifyPassword(password, storedHash);
}

export { hashPassword, verifyAccountPassword, verifyPassword };
