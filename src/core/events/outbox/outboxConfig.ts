import { defineEnvSchema, resolveEnv } from '../../config/envSchema';

/** The outbox variable the framework reads, with the default its reader applies. */
const outboxEnvSchema = defineEnvSchema({
	OUTBOX_CONCURRENCY: { integer: true, minimum: 1, maximum: 256, default: '1' },
});

function readOutboxConcurrency(env: Readonly<Record<string, string | undefined>>): number {
	return resolveEnv(outboxEnvSchema, env).OUTBOX_CONCURRENCY;
}

export { outboxEnvSchema, readOutboxConcurrency };
