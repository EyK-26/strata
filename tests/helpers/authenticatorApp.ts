import { createHmac } from 'node:crypto';

/**
 * The six digits an authenticator app shows for a base32 secret (RFC 6238, SHA-1, 30 s): now, or
 * `stepsAhead` periods later.
 */
function authenticatorCode(secret: string, stepsAhead = 0): string {
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

	const bits = Array.from(secret.replace(/=+$/, ''), (character) =>
		alphabet.indexOf(character).toString(2).padStart(5, '0'),
	).join('');

	const key = Buffer.from(bits.match(/.{8}/g)?.map((byte) => Number.parseInt(byte, 2)) ?? []);

	const counter = Buffer.alloc(8);

	counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + stepsAhead));

	const digest = createHmac('sha1', key).update(counter).digest();

	const offset = digest.readUInt8(digest.length - 1) & 0x0f;

	return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export { authenticatorCode };
