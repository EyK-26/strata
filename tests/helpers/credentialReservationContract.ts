import { expect } from 'bun:test';

import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { createCredentialAdmission, type ThrottleStore } from '#core/http/throttleMiddleware';

export async function assertCredentialReservations(
	store: ThrottleStore,
	replaceWindow: (pairKey: string) => Promise<void>,
	namespace: string,
) {
	const admit = createCredentialAdmission(store, { namespace, maxAttempts: 1, decaySeconds: 30 });

	const request = new Request('https://api.test/login', { method: 'POST' });

	const email = 'user@example.test';

	const address = '192.0.2.1';

	const from = (ipAddress: string, reserve?: (refund: () => Promise<void>) => void) =>
		runWithRequestMeta({ ipAddress, userAgent: null }, () => admit(request, email, reserve));

	let refund = async () => {};

	const reserve = (release: () => Promise<void>) => {
		refund = release;
	};

	const results = await Promise.all([from(address, reserve), from(address, reserve)]);

	expect(results.filter((result) => result?.status === 429)).toHaveLength(1);
	expect(results.filter((result) => result === undefined)).toHaveLength(1);
	expect((await from(address))?.status).toBe(429);
	await refund();
	await refund();
	expect(await from(address, reserve)).toBeUndefined();

	const hash = new Bun.CryptoHasher('sha256')
		.update(JSON.stringify([email, address]))
		.digest('hex');

	await replaceWindow(`${namespace}:credential-v3-pair:${hash}`);
	expect(await from(address)).toBeUndefined();
	await refund();
	expect((await from(address))?.status).toBe(429);
	expect(await from('192.0.2.2')).toBeUndefined();

	// A verified passkey sign-in gives back both requests of its ceremony, and no more.
	const passkey = (release?: (refund: () => Promise<void>) => void) =>
		runWithRequestMeta({ ipAddress: '192.0.2.3', userAgent: null }, () =>
			admit(request, email, release, 'passkey'),
		);

	expect(await passkey()).toBeUndefined();
	expect(await passkey(reserve)).toBeUndefined();
	expect((await passkey())?.status).toBe(429);
	await refund();
	expect(await passkey()).toBeUndefined();
	expect(await passkey()).toBeUndefined();
	expect((await passkey())?.status).toBe(429);
}

const purposes = ['login', 'recovery-request', 'recovery-complete'] as const;

/** Exhausting one credential purpose never spends another purpose's budget, in either direction. */
export async function assertSeparateCredentialPurposes(store: ThrottleStore, namespace: string) {
	const admit = createCredentialAdmission(store, { namespace, maxAttempts: 1, decaySeconds: 30 });

	const request = new Request('https://api.test/login', { method: 'POST' });

	for (const [index, exhausted] of purposes.entries()) {
		const email = `${exhausted}@example.test`;

		const ipAddress = `192.0.2.${index + 10}`;

		const attempt = (purpose: (typeof purposes)[number]) =>
			runWithRequestMeta({ ipAddress, userAgent: null }, () =>
				admit(request, email, undefined, purpose === 'login' ? undefined : purpose),
			);

		expect(await attempt(exhausted), exhausted).toBeUndefined();
		expect((await attempt(exhausted))?.status, exhausted).toBe(429);

		for (const other of purposes.filter((purpose) => purpose !== exhausted)) {
			expect(await attempt(other), `${other} after ${exhausted} is exhausted`).toBeUndefined();
		}
	}
}
