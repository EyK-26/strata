import { expect } from 'bun:test';

import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import {
	createCredentialAdmission,
	type ThrottleStore,
} from '@getstrata/core/http/throttleMiddleware';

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

	await replaceWindow(`${namespace}:credential-v2-pair:${hash}`);
	expect(await from(address)).toBeUndefined();
	await refund();
	expect((await from(address))?.status).toBe(429);
	expect(await from('192.0.2.2')).toBeUndefined();
}
