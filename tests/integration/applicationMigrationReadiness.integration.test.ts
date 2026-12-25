import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createServiceToken } from '@getstrata/core/contracts/token';
import { SQL } from 'bun';

import {
	type AppDefinition,
	type ApplicationAuthServices,
	composeDefinition,
} from '../../src/bootstrap/application/compose';
import { withMigrationPostgres } from '../helpers/migrationPostgres';

type Definition = AppDefinition<ApplicationAuthServices>;

function withReadinessApp(
	work: (
		definition: Definition,
		environment: Readonly<Record<string, string>>,
		migrationUrl: string,
	) => Promise<void>,
) {
	return withMigrationPostgres(async ({ runtimeUrl, url }) => {
		const root = await mkdtemp(join(tmpdir(), 'strata-migration-readiness-'));

		const definition: Definition = {
			root,
			database: () => ({ url: runtimeUrl, max: 2 }),

			tenancy: 'none',
			frontend: 'api',
			auth: {
				token: createServiceToken<ApplicationAuthServices>('migration-readiness.auth'),
				create: () => ({
					metadata: () => ({
						authenticate: async () =>
							({ status: 'absent', user: null, credentialSource: null }) as const,
						memberships: async () => [],
						workspaceAbilities: () => [],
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
		};

		const environment = {
			APP_ENV: 'development',
			APP_URL: 'http://localhost:3000',
			DATABASE_URL: runtimeUrl,
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			MAIL_DRIVER: 'log',
			SESSION_SECRET: 'test-application-secret-of-sufficient-length',
			SIGNED_URL_SECRET: 'test-application-signed-secret-of-sufficient-length',
		};

		try {
			await work(definition, environment, url);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}, 'migration_ready');
}

function migrationSource(file: string, changeDuringApply: boolean): string {
	return `
		export default {
			name: '001_witness',
			async up(db) {
				await db.unsafe('CREATE TABLE migration_witness (id integer)');
				if (${changeDuringApply}) {
					const { appendFile } = await import('node:fs/promises');
					await appendFile(${JSON.stringify(file)}, '\\n// Changed during application\\n');
				}
			},
			async down(db) { await db.unsafe('DROP TABLE migration_witness'); },
		};
	`;
}

test('HTTP readiness uses the conventional inventory for omitted and empty settings', () =>
	withReadinessApp(async (definition, environment, migrationUrl) => {
		const directory = join(definition.root, 'src/db/migrations');

		const file = join(directory, '001_witness.ts');

		const calls: boolean[] = [];

		const makeApp = (migrations?: typeof definition.migrations) =>
			composeDefinition({
				...definition,
				...(migrations ? { migrations } : {}),
				async ensureDatabase({ provision }) {
					calls.push(provision);
				},
			});

		const omitted = makeApp();

		const explicitEmpty = makeApp({});

		const owner = { ...environment, MIGRATION_DATABASE_URL: migrationUrl };

		const runtimeOnly = {
			...environment,
			MIGRATION_DATABASE_URL: 'postgres://unreachable@127.0.0.1:1/unused',
		};

		async function verify(app: ReturnType<typeof makeApp>, status: number, migrate = false) {
			const boot = await app.boot({
				mode: 'http',
				environment: migrate ? owner : runtimeOnly,
				migrate,
				server: { port: 0, native: { hostname: '127.0.0.1' } },
			});

			try {
				expect((await fetch(new URL('/live', boot.server.url))).status).toBe(200);
				expect((await fetch(new URL('/ready', boot.server.url))).status).toBe(status);
			} finally {
				expect((await boot.application.stop()).successful).toBe(true);
			}
		}

		await verify(omitted, 200);
		await mkdir(directory, { recursive: true });
		await writeFile(file, migrationSource(file, true));

		await verify(omitted, 503);
		await verify(explicitEmpty, 503);
		expect(calls).toEqual([false, false, false]);

		// The migration edits its source after loading. This boot uses the same checksum
		// for execution and readiness. Commands and subsequent boots read the new source.
		await verify(explicitEmpty, 200, true);
		expect(calls.at(-1)).toBe(true);
		expect(await omitted.migrations.status(owner)).toEqual([
			{ name: '001_witness', batch: 1, status: 'changed' },
		]);
		await verify(omitted, 503);

		await writeFile(file, migrationSource(file, true));
		await verify(omitted, 200);
		await verify(explicitEmpty, 200);
		await rm(directory, { recursive: true });
		await verify(explicitEmpty, 200);
	}));

test('only HTTP inventory and explicit file operations require an explicit migration directory', () =>
	withReadinessApp(async (input, environment, migrationUrl) => {
		const definition = { ...input, migrations: { directory: 'custom/migrations' } };

		const app = composeDefinition(definition);

		expect((await app.inspectRoutes(environment)).inventory).toBeDefined();
		const command = await app.boot({ mode: 'command', environment });

		expect((await command.application.stop()).successful).toBe(true);
		await expect(app.boot({ mode: 'http', environment })).rejects.toThrow('custom/migrations');
		await expect(app.migrations.status(environment)).rejects.toThrow('custom/migrations');

		await mkdir(join(definition.root, 'custom/migrations'), { recursive: true });
		const file = join(definition.root, 'custom/migrations/001_witness.ts');

		await writeFile(file, migrationSource(file, false));
		const owned = composeDefinition({
			...definition,
			async migrate(input) {
				return (await app.migrations.migrate(input ?? environment)) ?? 0;
			},
		});

		const boot = await owned.boot({
			mode: 'http',
			environment: { ...environment, MIGRATION_DATABASE_URL: migrationUrl },
			migrate: true,
			server: { port: 0, native: { hostname: '127.0.0.1' } },
		});

		try {
			expect((await fetch(new URL('/ready', boot.server.url))).status).toBe(200);
		} finally {
			expect((await boot.application.stop()).successful).toBe(true);
		}
	}));

test('readModels hands over the registered models and a connection it closes, booting nothing', () =>
	withReadinessApp(async (definition, environment) => {
		let ran = 0;

		const app = composeDefinition({
			...definition,
			createContextProviders: () => [{ name: 'witness', register: () => void ran++ }],
		});

		// The backend the work ran on, which must be gone once readModels has answered.
		const backends: number[] = [];

		const read = (sql: string) =>
			app.migrations.readModels(environment, async ({ models, execute }) => {
				expect(models).toEqual([]);

				const [backend] = await execute<{ pid: number }>({
					text: 'SELECT pg_backend_pid() AS pid',
					params: [],
				});

				backends.push(backend?.pid ?? 0);

				return execute<{ count: number }>({ text: sql, params: [['a', 'b']] });
			});

		const [row] = await read('SELECT cardinality($1::text[]) AS count');

		expect(row?.count).toBe(2);
		await expect(read('SELECT missing_column, $1::text[]')).rejects.toThrow('missing_column');

		const observer = new SQL({ url: environment.DATABASE_URL ?? '', max: 1 });

		try {
			const alive = async () =>
				(await observer`SELECT 1 FROM pg_stat_activity WHERE pid IN ${observer(backends)}`).length;

			for (let attempt = 0; attempt < 100 && (await alive()); attempt++) {
				await Bun.sleep(50);
			}

			expect(backends).toHaveLength(2);
			expect(await alive()).toBe(0);
		} finally {
			await observer.close();
		}

		expect(ran).toBe(0);
	}));
