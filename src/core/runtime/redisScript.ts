import type { RedisCommandClient } from './redisCommandChannel';

/** The digest of each script sent so far; the scripts are constants, so this stays small. */
const digests = new Map<string, string>();

function digestOf(script: string): string {
	let digest = digests.get(script);

	if (digest === undefined) {
		digest = new Bun.CryptoHasher('sha1').update(script).digest('hex');
		digests.set(script, digest);
	}

	return digest;
}

/**
 * Runs a Lua script, naming it by digest so its text is not sent on every call. A server
 * that does not hold it answers `NOSCRIPT` without running anything; only then is the text
 * sent. No other failure is followed by a second attempt.
 */
async function runScript(
	client: RedisCommandClient,
	script: string,
	keys: readonly string[],
	args: readonly string[],
	{ readOnly = false }: { readonly readOnly?: boolean } = {},
): Promise<unknown> {
	const rest = [String(keys.length), ...keys, ...args];

	try {
		return await client.send(readOnly ? 'EVALSHA_RO' : 'EVALSHA', [digestOf(script), ...rest]);
	} catch (error) {
		if (!(error instanceof Error) || !error.message.startsWith('NOSCRIPT')) {
			throw error;
		}

		return client.send(readOnly ? 'EVAL_RO' : 'EVAL', [script, ...rest]);
	}
}

export { runScript };
