// Shared defineApp fixture (compiled packages) used by runtime benchmarks.
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { defineApp } from '@getstrata/bootstrap/application';
import { createServiceToken } from '@getstrata/core/contracts/token';

export function benchDefinition(extra: Record<string, unknown> = {}) {
	const root = mkdtempSync(join(import.meta.dir, 'app-'));
	Object.assign(process.env, {
		APP_ENV: 'development',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		SESSION_SECRET: 'bench-application-secret-of-sufficient-length',
		SIGNED_URL_SECRET: 'bench-application-signed-secret-of-sufficient-length',
		APP_URL: 'http://127.0.0.1',
		RATE_LIMIT_PER_MINUTE: '1000000000',
	});
	for (const k of ['REDIS_URL', 'DATABASE_URL', 'APP_DATABASE_URL', 'MIGRATION_DATABASE_URL']) delete process.env[k];
	return {
		root,
		database: () => ({ driver: 'sqlite', filename: join(root, 'database.sqlite') }),
		models: [],
		repositories: [],
		migrate: async () => {},
		outbox: { listeners: [] },
		tenancy: 'none',
		frontend: 'api',
		defaults: { DATABASE_URL: 'sqlite:database.sqlite' },
		auth: {
			token: createServiceToken('bench.auth'),
			create: () => ({
				metadata: () => ({
					authenticate: async () => ({ status: 'absent', user: null, credentialSource: null }) as const,
					memberships: async () => [],
					userTenantId: async () => 1,
					tenant: async (id: number) => ({ id, slug: `t${id}` }),
				}),
				config: {
					signatureSecret: 'bench-secret',
					sessionCookie: { cookieName: 'bench_session', production: false },
					passwordConfirmation: { secret: 'bench-secret', cookieName: 'bench_confirm', ttlSeconds: 60 },
				},
			}),
		},
		...extra,
	} as never;
}

export { defineApp };
