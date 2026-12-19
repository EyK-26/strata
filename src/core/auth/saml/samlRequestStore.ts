import { createHash } from 'node:crypto';

import type { DatabaseSession, TransactionSession } from '../../database/session';

export const SAML_REQUEST_TTL_MS = 10 * 60 * 1000;

/** Each instance supplies a node-saml cache for a single verified browser flow. */
export type SamlRequestCache = (scope: string) => {
	saveAsync(key: string, value: string): Promise<{ value: string; createdAt: number } | null>;
	getAsync(key: string): Promise<string | null>;
	removeAsync(key: string | null): Promise<string | null>;
	consumeAsync(key: string): Promise<string | null>;
};

function flowKey(scope: string, id: string): string {
	return createHash('sha256')
		.update(JSON.stringify([scope, id]))
		.digest('hex');
}

export function createMemorySamlRequestCache(): SamlRequestCache {
	const requests = new Map<string, { value: string; createdAt: number }>();

	return (scope) => {
		function lookup(id: string, remove: boolean) {
			const key = flowKey(scope, id);

			const item = requests.get(key);

			const expired = item && item.createdAt + SAML_REQUEST_TTL_MS <= Date.now();

			if (remove || expired) {
				requests.delete(key);
			}

			return expired ? null : (item?.value ?? null);
		}

		return {
			async saveAsync(id, value) {
				const createdAt = Date.now();

				for (const [key, request] of requests) {
					if (request.createdAt + SAML_REQUEST_TTL_MS <= createdAt) {
						requests.delete(key);
					}
				}

				const item = { value, createdAt };

				requests.set(flowKey(scope, id), item);

				return item;
			},
			getAsync: async (id) => lookup(id, false),
			removeAsync: async (id) => (id === null ? null : lookup(id, true)),
			consumeAsync: async (id) => lookup(id, true),
		};
	};
}

export function createSqlSamlRequestCache(
	database: DatabaseSession | TransactionSession,
): SamlRequestCache {
	return (scope) => {
		async function lookup(id: string, consume: boolean): Promise<string | null> {
			const rows = await database.execute<{ value: string }>({
				text: consume
					? 'DELETE FROM auth_saml_requests WHERE request_key = $1 AND expires_at > CURRENT_TIMESTAMP RETURNING value'
					: 'SELECT value FROM auth_saml_requests WHERE request_key = $1 AND expires_at > CURRENT_TIMESTAMP',
				params: [flowKey(scope, id)],
			});

			return rows[0]?.value ?? null;
		}

		return {
			async saveAsync(id, value) {
				const createdAt = Date.now();

				await database.transaction(async (selected) => {
					await selected.execute({
						text: 'DELETE FROM auth_saml_requests WHERE expires_at <= CURRENT_TIMESTAMP',
						params: [],
					});
					await selected.execute({
						text: "INSERT INTO auth_saml_requests (request_key, value, expires_at) VALUES ($1, $2, CURRENT_TIMESTAMP + $3 * INTERVAL '1 millisecond')",
						params: [flowKey(scope, id), value, SAML_REQUEST_TTL_MS],
					});
				});

				return { value, createdAt };
			},
			getAsync: (id) => lookup(id, false),
			removeAsync: async (id) => (id === null ? null : lookup(id, true)),
			consumeAsync: (id) => lookup(id, true),
		};
	};
}
