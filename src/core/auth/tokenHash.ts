import { createHmac } from 'node:crypto';

import { requireConfiguredSecret, requireSigningKey } from '../runtime/appKeyPrefix';

function resolveTokenPepper(env: Readonly<Record<string, string | undefined>>): string {
	return requireConfiguredSecret(['TOKEN_HASH_PEPPER'], 'token-pepper', env);
}

function hashApiToken(token: string, pepper: string): string {
	return createHmac('sha256', requireSigningKey(pepper, 'token pepper'))
		.update(token)
		.digest('hex');
}

export { hashApiToken, resolveTokenPepper };
