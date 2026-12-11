// Minimal defineApp fixture on the compiled packages (my own copy, not the auditor's).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApplicationRoutes, defineApp } from '@getstrata/bootstrap/application';
import { createServiceToken } from '@getstrata/core/contracts/token';

export const PG_URL = 'postgresql://postgres:pw@localhost:5432/audit_verify_perf';

export function fixture(extra: Record<string, unknown> = {}) {
	const root = mkdtempSync(join(process.env.FIXTURE_TMP ?? tmpdir(), 'vperf-app-'));
	Object.assign(process.env, {
		APP_ENV: 'development',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		SESSION_SECRET: 'verify-perf-application-secret-of-sufficient-length',
		SIGNED_URL_SECRET: 'verify-perf-application-signed-secret-of-sufficient-length',
		APP_URL: 'http://127.0.0.1',
		RATE_LIMIT_PER_MINUTE: process.env.RATE_LIMIT_PER_MINUTE ?? '1000000000',
	});
	for (const k of ['REDIS_URL', 'DATABASE_URL', 'APP_DATABASE_URL', 'MIGRATION_DATABASE_URL']) delete process.env[k];
	if (process.env.VP_REDIS_URL) process.env.REDIS_URL = process.env.VP_REDIS_URL;
	return defineApp({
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
			token: createServiceToken('verify.auth'),
			create: () => ({
				metadata: () => ({
					authenticate: async () => ({ status: 'absent', user: null, credentialSource: null }) as const,
					memberships: async () => [],
					userTenantId: async () => 1,
					tenant: async (id: number) => ({ id, slug: `t${id}` }),
				}),
				config: {
					signatureSecret: 'verify-secret',
					sessionCookie: { cookieName: 'verify_session', production: false },
					passwordConfirmation: { secret: 'verify-secret', cookieName: 'verify_confirm', ttlSeconds: 60 },
				},
			}),
		},
		...extra,
	} as never) as any;
}

export { buildApplicationRoutes };

export function stats(xs: number[]) {
	const s = [...xs].sort((a, b) => a - b);
	const med = s[Math.floor(s.length / 2)]!;
	const spread = (s.at(-1)! - s[0]!) / med;
	return { med, min: s[0]!, max: s.at(-1)!, noisy: spread > 0.2, fmt: (d = 1) => `${med.toFixed(d)} [${s[0]!.toFixed(d)}..${s.at(-1)!.toFixed(d)}]${spread > 0.2 ? ' NOISY' : ''}` };
}
