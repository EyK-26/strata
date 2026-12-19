import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createServiceToken } from '@getstrata/core/contracts/token';

import {
	type AppDefinition,
	type ApplicationAuthServices,
	defineApp,
} from '../../src/bootstrap/application';

import {
	createIsolatedPostgres,
	isolatedConnection,
	type IsolatedPostgres,
} from './isolatedPostgres';

export interface DefinedApplication {
	readonly database: IsolatedPostgres;
	readonly root: string;
	readonly definition: AppDefinition<ApplicationAuthServices>;
	readonly app: ReturnType<typeof defineApp<ApplicationAuthServices>>;
	/** The complete environment each boot receives; pass it as `environment`. */
	readonly environment: Readonly<Record<string, string | undefined>>;
	/** Drops the database and the root folder; stop every booted application first. */
	cleanup(): Promise<void>;
}

/**
 * A minimal `defineApp` application on its own empty PostgreSQL database, with no modules,
 * jobs or listeners unless `overrides.discovery` lists them. Boots read only `environment`.
 */
export async function defineTestApplication(
	overrides: Partial<AppDefinition<ApplicationAuthServices>> = {},
	label = 'defined_application',
): Promise<DefinedApplication> {
	const database = await createIsolatedPostgres(label);

	const root = await mkdtemp(join(tmpdir(), 'strata-defined-application-'));

	const environment = Object.freeze({
		APP_ENV: 'development',
		APP_URL: 'http://localhost:3000',
		DATABASE_URL: database.url,
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		MAIL_DRIVER: 'log',
		SCHEDULER_DRIVER: 'disabled',
		REDIS_URL: '',
		SESSION_SECRET: 'test-application-secret-of-sufficient-length',
		SIGNED_URL_SECRET: 'test-application-signed-secret-of-sufficient-length',
	});

	const definition: AppDefinition<ApplicationAuthServices> = {
		root,
		database: () => isolatedConnection(database),
		models: [],
		repositories: [],
		migrate: async () => {},
		outbox: { listeners: [] },
		tenancy: 'none',
		frontend: 'api',
		discovery: { modules: [], jobs: [], listeners: [] },
		auth: {
			token: createServiceToken<ApplicationAuthServices>('test.defined-application.auth'),
			create: () => ({
				metadata: () => ({
					authenticate: async () =>
						({ status: 'absent', user: null, credentialSource: null }) as const,
					memberships: async () => [],
					userTenantId: async () => 1,
					tenant: async () => null,
				}),
				config: {
					signatureSecret: 'test-secret',
					sessionCookie: { cookieName: 'test_session', production: false },
					passwordConfirmation: {
						secret: 'test-secret',
						cookieName: 'test_confirm',
						ttlSeconds: 60,
					},
				},
			}),
		},
		...overrides,
	};

	return {
		database,
		root,
		definition,
		app: defineApp(definition),
		environment,
		async cleanup() {
			try {
				await database.drop();
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	};
}
