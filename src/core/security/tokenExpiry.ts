import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';

/** The typed API-token variables the framework reads; unset means tokens do not expire. */
const tokenExpiryEnvSchema = defineEnvSchema({
	API_TOKEN_DEFAULT_EXPIRY_DAYS: { integer: true, minimum: 1 },
});

function resolveDefaultTokenExpiryDays(value?: string): number | null {
	return (
		resolveEnv(tokenExpiryEnvSchema, { API_TOKEN_DEFAULT_EXPIRY_DAYS: value })
			.API_TOKEN_DEFAULT_EXPIRY_DAYS ?? null
	);
}

export { resolveDefaultTokenExpiryDays, tokenExpiryEnvSchema };
