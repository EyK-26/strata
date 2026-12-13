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

/** Fail closed on malformed stored scopes and deadlines. Touches use the
 * observed last_used_at as a compare-and-set condition in the account scope. */
export function readApiToken(
	row: { get(key: 'expires_at' | 'abilities' | 'last_used_at'): unknown },
	now = Date.now(),
) {
	const millis = (value: unknown) =>
		value instanceof Date ? value.getTime() : Date.parse(String(value));

	const expiry = millis(row.get('expires_at'));

	if (!Number.isFinite(expiry) || expiry <= now) {
		return null;
	}

	let abilities: unknown;

	try {
		abilities = JSON.parse(String(row.get('abilities')));
	} catch {
		return null;
	}

	if (
		!Array.isArray(abilities) ||
		!abilities.every(
			(item): item is string => typeof item === 'string' && item.length > 0 && item !== '*',
		)
	) {
		return null;
	}

	const last = row.get('last_used_at');

	return { abilities, touch: !last || now - millis(last) >= 60_000 };
}
