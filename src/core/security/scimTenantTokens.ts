import { timingSafeCompareString } from './timingSafeCompare';

function parseScimTenantTokens(raw: string | undefined): Map<number, string> {
	const tokens = new Map<number, string>();

	if (raw === undefined || raw.trim() === '') {
		return tokens;
	}

	const credentials = new Set<string>();

	for (const entry of raw.split(',')) {
		const separator = entry.indexOf(':');

		const tenantPart = entry.slice(0, separator).trim();

		const token = entry.slice(separator + 1).trim();

		const tenantId = Number(tenantPart);

		if (
			separator < 1 ||
			!/^[1-9]\d*$/.test(tenantPart) ||
			!Number.isSafeInteger(tenantId) ||
			!token ||
			/\s/.test(token) ||
			tokens.has(tenantId) ||
			credentials.has(token)
		) {
			throw new TypeError('Invalid or ambiguous SCIM tenant token configuration.');
		}

		tokens.set(tenantId, token);
		credentials.add(token);
	}

	return tokens;
}

/** Validate once during application assembly; credentials never follow later environment changes. */
function createScimTokenResolver(
	env: Readonly<Record<string, string | undefined>>,
): (token: string) => number | null {
	const tenantTokens = parseScimTenantTokens(env.SCIM_TENANT_TOKENS);

	const fallbackToken = env.SCIM_BEARER_TOKEN?.trim() ?? '';

	// SCIM_BEARER_TOKEN is the token of workspace 1.
	if (fallbackToken && tenantTokens.has(1)) {
		throw new TypeError(
			'Workspace 1 has a token in both SCIM_BEARER_TOKEN and SCIM_TENANT_TOKENS; use one.',
		);
	}

	if (
		fallbackToken &&
		([...tenantTokens.values()].includes(fallbackToken) || /\s/.test(fallbackToken))
	) {
		throw new TypeError('Invalid or ambiguous SCIM bearer token configuration.');
	}

	return (token) => {
		const presented = token.trim();

		if (!presented) {
			return null;
		}

		for (const [tenantId, expectedToken] of tenantTokens) {
			if (timingSafeCompareString(presented, expectedToken)) {
				return tenantId;
			}
		}

		return fallbackToken && timingSafeCompareString(presented, fallbackToken) ? 1 : null;
	};
}

function resolveScimTenantFromToken(
	token: string,
	env: Readonly<Record<string, string | undefined>>,
): number | null {
	return createScimTokenResolver(env)(token);
}

export { createScimTokenResolver, parseScimTenantTokens, resolveScimTenantFromToken };
