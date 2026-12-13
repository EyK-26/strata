import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';

/** Production requires an explicit lifetime. Local apps use the same 30 days as the starter. */
const tokenExpiryEnvSchema = defineEnvSchema({
	API_TOKEN_DEFAULT_EXPIRY_DAYS: { integer: true, minimum: 1 },
});

function resolveDefaultTokenExpiryDays(value?: string): number {
	return (
		resolveEnv(tokenExpiryEnvSchema, { API_TOKEN_DEFAULT_EXPIRY_DAYS: value })
			.API_TOKEN_DEFAULT_EXPIRY_DAYS ?? 30
	);
}

export { resolveDefaultTokenExpiryDays, tokenExpiryEnvSchema };
