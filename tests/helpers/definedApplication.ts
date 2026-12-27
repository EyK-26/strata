import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SQL } from 'bun';

import {
	composeApplication,
	type ComposedApplication,
} from '../../src/bootstrap/application/compose';
import type { ApplicationInput } from '../../src/bootstrap/application/definition';
import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';

import { createIsolatedPostgres, type IsolatedPostgres } from './isolatedPostgres';

export interface DefinedApplication {
	readonly database: IsolatedPostgres;
	readonly root: string;
	readonly definition: ApplicationInput;
	readonly app: ComposedApplication;
	/** The complete environment each boot receives; pass it as `environment`. */
	readonly environment: Readonly<Record<string, string | undefined>>;
	/** Drops the database and the root folder; stop every booted application first. */
	cleanup(): Promise<void>;
}

/**
 * A minimal application without accounts on its own empty PostgreSQL database, with no modules,
 * jobs or listeners unless `overrides.register` lists them. Boots read only `environment`.
 */
export async function defineTestApplication(
	overrides: Partial<ApplicationInput> = {},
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
		REDIS_URL: '',
		SESSION_SECRET: 'test-application-secret-of-sufficient-length',
		SIGNED_URL_SECRET: 'test-application-signed-secret-of-sufficient-length',
	});

	const definition: ApplicationInput = { name: 'test', ...overrides };

	return {
		database,
		root,
		definition,
		app: composeApplication(definition, { root }),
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

/** Create the account tables an application with `auth` reads, and grant its runtime role. */
export async function createAccountSchema(
	app: ComposedApplication,
	environment: Readonly<Record<string, string | undefined>>,
	options: { readonly rls?: boolean; readonly scim?: boolean } = {},
): Promise<void> {
	await app.migrations.withDatabase(environment, (db) =>
		createAccountSchemaMigration('0001_account_schema', options).up(db),
	);
}

/**
 * The account tables of an application without workspaces, in the database `owner` is connected
 * to. They have the workspace column SCIM needs, because the shared users model has it.
 */
export async function createAccountTables(owner: SQL): Promise<void> {
	await createAccountSchemaMigration('0001_account_schema', { scim: true }).up({
		unsafe: async <Row>(text: string, params: readonly unknown[] = []) =>
			owner.unsafe<Row[]>(text, [...params]),
	});
}
