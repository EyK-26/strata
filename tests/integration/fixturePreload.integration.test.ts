import { expect } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { SQL } from 'bun';

import { prepareTestWorkerEnvironment } from '../../scripts/test-workers';
import { postgresAdminTest } from '../helpers/infrastructure';
import { createIsolatedPostgres } from '../helpers/isolatedPostgres';
import { WORKER_ENVIRONMENT_KEYS } from '../helpers/testWorkerEnvironment';

postgresAdminTest(
	'real --isolate preloads retain one prepared fixture and fresh file state',
	async () => {
		const directory = await mkdtemp(join(tmpdir(), 'strata-preload-'));

		let database: Awaited<ReturnType<typeof createIsolatedPostgres>> | undefined;

		let sql: SQL | undefined;

		const root = resolve(import.meta.dir, '../..');

		const failures: unknown[] = [];

		try {
			database = await createIsolatedPostgres('preload');
			sql = new SQL({ url: database.url, database: database.name, max: 1 });
			const original = {
				...process.env,
				APP_ENV: 'test',
				DATABASE_URL: database.url,
				STRATA_ALLOW_TEST_DB_RESET: '',
				SKIP_FIXTURE_TEST_BOOTSTRAP: '',
			};

			const prepared = await prepareTestWorkerEnvironment(original);

			expect(prepared.SKIP_FIXTURE_TEST_BOOTSTRAP).toBe('1');
			expect(original.SKIP_FIXTURE_TEST_BOOTSTRAP).toBe('');
			expect(await sql.unsafe('SELECT count(*)::int AS n FROM users')).toEqual([{ n: 2 }]);
			await sql.unsafe('CREATE TABLE preload_witness (file text PRIMARY KEY)');
			await sql.unsafe("UPDATE organization SET name='Retained preload witness' WHERE id=1");
			const worker = Object.fromEntries(
				WORKER_ENVIRONMENT_KEYS.map((key) => [
					key,
					key === 'REDIS_URL'
						? 'redis://127.0.0.1:1'
						: key.endsWith('PASSWORD')
							? 'unused'
							: original.DATABASE_URL,
				]),
			);

			const environmentFile = join(directory, 'workers.json');

			await writeFile(environmentFile, JSON.stringify({ version: 1, workers: { '1': worker } }), {
				mode: 0o600,
			});
			const files: string[] = [];

			for (const name of ['first', 'second']) {
				const file = join(directory, `${name}.test.ts`);

				files.push(file);
				await writeFile(
					file,
					`import {expect,test} from 'bun:test';
import {fixtureDatabase} from ${JSON.stringify(join(root, 'tests/helpers/fixtureDatabase.ts'))};
test(${JSON.stringify(name)},async()=>{
  expect(Reflect.get(globalThis,'strataPreloadWitness')).toBeUndefined();
  Reflect.set(globalThis,'strataPreloadWitness',true);
  const db=fixtureDatabase.connection();
  expect(await db.unsafe('SELECT count(*)::int AS n FROM users')).toEqual([{n:2}]);
  expect(await db.unsafe('SELECT name FROM organization WHERE id=1')).toEqual([{name:'Retained preload witness'}]);
  await db.unsafe('INSERT INTO preload_witness(file) VALUES($1)',[${JSON.stringify(name)}]);
});`,
				);
			}

			const child = Bun.spawn([process.execPath, 'test', '--isolate', ...files], {
				cwd: root,
				env: {
					...prepared,
					// Only the first preload can replace this deliberately refused target.
					DATABASE_URL: 'postgres://decoy@127.0.0.1:1/production',
					STRATA_TEST_WORKER_ENV_FILE: environmentFile,
					BUN_TEST_WORKER_ID: '1',
				},
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 30_000,
			});

			const [exitCode, stdout, stderr] = await Promise.allSettled([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);

			if (
				exitCode.status === 'rejected' ||
				stdout.status === 'rejected' ||
				stderr.status === 'rejected'
			) {
				throw new AggregateError(
					[exitCode, stdout, stderr].flatMap((result) =>
						result.status === 'rejected' ? [result.reason] : [],
					),
					'Native preload process and stream observation failed',
				);
			}

			expect(exitCode.value, stdout.value + stderr.value).toBe(0);
			expect(stdout.value + stderr.value).toContain('2 pass');
			expect(await sql.unsafe('SELECT file FROM preload_witness ORDER BY file')).toEqual([
				{ file: 'first' },
				{ file: 'second' },
			]);
			// A later invocation prepares a fresh fixture; there is no process-global reset cache.
			await prepareTestWorkerEnvironment(original);
			expect((await sql.unsafe('SELECT name FROM organization WHERE id=1'))[0]?.name).not.toBe(
				'Retained preload witness',
			);
		} catch (error) {
			failures.push(error);
		} finally {
			for (const close of [
				() => sql?.close(),
				() => database?.drop(),
				() => rm(directory, { recursive: true, force: true }),
			]) {
				try {
					await close();
				} catch (error) {
					failures.push(error);
				}
			}
		}

		if (failures.length === 1) {
			throw failures[0];
		}

		if (failures.length) {
			throw new AggregateError(failures, 'Preload qualification and owned cleanup failed');
		}
	},
	60_000,
);
