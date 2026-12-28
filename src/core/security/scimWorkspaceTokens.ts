import { timingSafeCompareString } from './timingSafeCompare';

function parseScimWorkspaceTokens(raw: string | undefined): Map<number, string> {
	const tokens = new Map<number, string>();

	if (raw === undefined || raw.trim() === '') {
		return tokens;
	}

	const credentials = new Set<string>();

	for (const entry of raw.split(',')) {
		const separator = entry.indexOf(':');

		const workspacePart = entry.slice(0, separator).trim();

		const token = entry.slice(separator + 1).trim();

		const workspaceId = Number(workspacePart);

		if (
			separator < 1 ||
			!/^[1-9]\d*$/.test(workspacePart) ||
			!Number.isSafeInteger(workspaceId) ||
			!token ||
			/\s/.test(token) ||
			tokens.has(workspaceId) ||
			credentials.has(token)
		) {
			throw new TypeError('Invalid or ambiguous SCIM workspace token configuration.');
		}

		tokens.set(workspaceId, token);
		credentials.add(token);
	}

	return tokens;
}

/** Validate once during application assembly; credentials never follow later environment changes. */
function createScimTokenResolver(
	env: Readonly<Record<string, string | undefined>>,
): (token: string) => number | null {
	const workspaceTokens = parseScimWorkspaceTokens(env.SCIM_WORKSPACE_TOKENS);

	const fallbackToken = env.SCIM_BEARER_TOKEN?.trim() ?? '';

	// SCIM_BEARER_TOKEN is the token of workspace 1.
	if (fallbackToken && workspaceTokens.has(1)) {
		throw new TypeError(
			'Workspace 1 has a token in both SCIM_BEARER_TOKEN and SCIM_WORKSPACE_TOKENS; use one.',
		);
	}

	if (
		fallbackToken &&
		([...workspaceTokens.values()].includes(fallbackToken) || /\s/.test(fallbackToken))
	) {
		throw new TypeError('Invalid or ambiguous SCIM bearer token configuration.');
	}

	return (token) => {
		const presented = token.trim();

		if (!presented) {
			return null;
		}

		for (const [workspaceId, expectedToken] of workspaceTokens) {
			if (timingSafeCompareString(presented, expectedToken)) {
				return workspaceId;
			}
		}

		return fallbackToken && timingSafeCompareString(presented, fallbackToken) ? 1 : null;
	};
}

export { createScimTokenResolver, parseScimWorkspaceTokens };
