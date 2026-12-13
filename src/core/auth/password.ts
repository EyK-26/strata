// Bun uses KiB for Argon2 memoryCost. Keep the missing-account verification
// on the same parameters without doing an extra hash on the first request.
const MEMORY_KIB = 19 * 1024;

const PASSES = 2;

const ABSENT_ACCOUNT_HASH =
	`$argon2id$v=19$m=${MEMORY_KIB},t=${PASSES},p=1$` +
	'AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

async function hashPassword(password: string): Promise<string> {
	return await Bun.password.hash(password, {
		algorithm: 'argon2id',
		memoryCost: MEMORY_KIB,
		timeCost: PASSES,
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
		await verifyPassword(password, ABSENT_ACCOUNT_HASH);

		return false;
	}

	return await verifyPassword(password, storedHash);
}

export { hashPassword, verifyAccountPassword, verifyPassword };
