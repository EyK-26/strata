import { SAML_REQUEST_TTL_MS, type SamlRequestCache } from '#core/auth/saml/samlRequestStore';

/** Keeps the sent requests in memory, for provider tests that have no database. */
export function createMemorySamlRequestCache(): SamlRequestCache {
	const requests = new Map<string, { value: string; createdAt: number }>();

	return (scope) => {
		function lookup(id: string, remove: boolean) {
			const key = JSON.stringify([scope, id]);

			const item = requests.get(key);

			const expired = item && item.createdAt + SAML_REQUEST_TTL_MS <= Date.now();

			if (remove || expired) {
				requests.delete(key);
			}

			return expired ? null : (item?.value ?? null);
		}

		return {
			async saveAsync(id, value) {
				const item = { value, createdAt: Date.now() };

				requests.set(JSON.stringify([scope, id]), item);

				return item;
			},
			getAsync: async (id) => lookup(id, false),
			removeAsync: async (id) => (id === null ? null : lookup(id, true)),
			consumeAsync: async (id) => lookup(id, true),
		};
	};
}
