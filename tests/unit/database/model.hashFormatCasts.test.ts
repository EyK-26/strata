import { expect, spyOn, test } from 'bun:test';

import { dehydrateValue } from '@getstrata/core/database/model';

test('hashed casts preserve complete Bun bcrypt and Argon2 hashes without hashing or verification', async () => {
	const bcrypt = await Bun.password.hash('existing password', { algorithm: 'bcrypt', cost: 4 });

	const hashes = [bcrypt, bcrypt.replace('$2b$', '$2a$'), bcrypt.replace('$2b$', '$2y$')];

	for (const algorithm of ['argon2d', 'argon2i', 'argon2id'] as const) {
		hashes.push(
			await Bun.password.hash('existing password', { algorithm, memoryCost: 8, timeCost: 1 }),
		);
	}

	const hash = spyOn(Bun.password, 'hash').mockRejectedValue(new Error('unexpected hash'));

	const verify = spyOn(Bun.password, 'verify').mockRejectedValue(
		new Error('unexpected verification'),
	);

	const verifySync = spyOn(Bun.password, 'verifySync').mockImplementation(() => {
		throw new Error('unexpected synchronous verification');
	});

	try {
		for (const value of hashes) {
			expect(await dehydrateValue(value, 'hashed')).toBe(value);
		}

		expect(hash).not.toHaveBeenCalled();
		expect(verify).not.toHaveBeenCalled();
		expect(verifySync).not.toHaveBeenCalled();
	} finally {
		hash.mockRestore();
		verify.mockRestore();
		verifySync.mockRestore();
	}
});

test('incomplete and malformed hash-shaped passwords are hashed with Argon2id', async () => {
	const replacement = await Bun.password.hash('replacement', { algorithm: 'bcrypt', cost: 4 });

	const salt = Buffer.from('sixteen-byte-salt').toString('base64').replace(/=+$/, '');

	const digest = Buffer.from('a complete digest value').toString('base64').replace(/=+$/, '');

	const argon = `$argon2id$v=19$m=8,t=1,p=1$${salt}$${digest}`;

	const invalid = [
		'$2b$',
		'$2b$12$truncated',
		replacement.slice(0, -1),
		`${replacement}extra`,
		replacement.replace('$2b$', '$2x$'),
		replacement.replace('$04$', '$03$'),
		replacement.replace('$04$', '$32$'),
		'$argon2$',
		'$argon2id$not-a-hash',
		argon.replace('v=19', 'v=20'),
		argon.replace('m=8', 'm=7'),
		argon.replace('m=8', 'm=4294967296'),
		argon.replace('t=1', 't=0'),
		argon.replace('p=1', 'p=0'),
		argon.replace('p=1', 'p=2'),
		argon.replace(salt, 'c2FsdA'),
		argon.replace(digest, 'YQ'),
		`${argon}=`,
		`${argon}extra$`,
	];

	const hash = spyOn(Bun.password, 'hash').mockResolvedValue(replacement);

	try {
		for (const value of invalid) {
			expect(await dehydrateValue(value, 'hashed')).toBe(replacement);
			expect(hash).toHaveBeenLastCalledWith(value, {
				algorithm: 'argon2id',
				memoryCost: 19 * 1024,
				timeCost: 2,
			});
		}

		expect(hash).toHaveBeenCalledTimes(invalid.length);
	} finally {
		hash.mockRestore();
	}
});

test('a prefix-shaped plaintext password remains verifiable after write casting', async () => {
	const plain = '$argon2id$not-a-password-hash';

	const hashed = await dehydrateValue(plain, 'hashed');

	expect(hashed).not.toBe(plain);
	expect(await Bun.password.verify(plain, String(hashed))).toBe(true);
});
