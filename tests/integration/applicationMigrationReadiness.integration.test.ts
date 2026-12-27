import { expect, test } from 'bun:test';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import { service } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';

import { composeApplication } from '../../src/bootstrap/application/compose';
import { withMigrationPostgres } from '../helpers/migrationPostgres';

function withReadinessApp(
	work: (
		root: string,
		environment: Readonly<Record<string, string>>,
		migrationUrl: string,
	) => Promise<void>,
) {
	return withMigrationPostgres(async ({ runtimeUrl, url }) => {
		const root = await mkdtemp(join(tmpdir(), 'strata-migration-readiness-'));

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
			await work(root, environment, url);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}, 'migration_ready');
}

const migrationSource = `
	export default {
		name: '001_witness',
		async up(db) { await db.unsafe('CREATE TABLE migration_witness (id integer)'); },
		async down(db) { await db.unsafe('DROP TABLE migration_witness'); },
	};
`;

test('HTTP readiness compares the recorded migrations with the files of src/db/migrations', () =>
	withReadinessApp(async (root, environment, migrationUrl) => {
		const directory = join(root, 'src/db/migrations');

		const file = join(directory, '001_witness.ts');

		const app = composeApplication({ name: 'test' }, { root });

		const owner = { ...environment, MIGRATION_DATABASE_URL: migrationUrl };

		const runtimeOnly = {
			...environment,
			MIGRATION_DATABASE_URL: 'postgres://unreachable@127.0.0.1:1/unused',
		};

		async function verify(status: number, migrate = false) {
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

		await verify(200);
		await mkdir(directory, { recursive: true });
		await writeFile(file, migrationSource);

		await verify(503);
		await verify(200, true);

		// An applied migration is known by its name, so a file edited since it ran stays ready.
		await appendFile(file, '\n// Edited after it ran\n');
		expect(await app.migrations.status(owner)).toEqual([
			{ name: '001_witness', batch: 1, status: 'up' },
		]);
		await verify(200);
		await rm(directory, { recursive: true });
		await verify(200);
	}));

test('readModels hands over the registered models and a connection it closes, booting nothing', () =>
	withReadinessApp(async (root, environment) => {
		let ran = 0;

		const app = composeApplication(
			{
				name: 'test',
				register: {
					providers: [service(createServiceToken<number>('witness'), { create: () => ++ran })],
				},
			},
			{ root },
		);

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
