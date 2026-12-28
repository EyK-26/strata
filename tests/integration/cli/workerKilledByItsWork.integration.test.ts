/**
 * Work that ends the process of its worker is started as often as it may fail, by either worker,
 * and then recorded without another start.
 */
import { afterAll, beforeAll, expect } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RedisClient, SQL } from 'bun';

import { bootApplication } from '#bootstrap/application';
import { QUEUE_TOKEN } from '#core/contracts/serviceTokens';
import { createFrameworkSchemaMigration } from '#core/database/migrations/frameworkSchema';

import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import {
	EVENT,
	selfKillingApplication,
	SelfKillingJob,
} from '../../fixtures/selfKillingApplication';
import { redisTest } from '../../helpers/infrastructure';
import { createIsolatedPostgres, type IsolatedPostgres } from '../../helpers/isolatedPostgres';

const cli = join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts');

const prefix = `killed-worker-${crypto.randomUUID()}`;

let root: string;

let database: IsolatedPostgres;

let sql: SQL;

let environment: Record<string, string | undefined>;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'strata-killed-worker-'));
	await mkdir(join(root, 'src'));
	await writeFile(
		join(root, 'src/app.ts'),
		`export { selfKillingApplication as default } from ${JSON.stringify(
			join(import.meta.dir, '../../fixtures/selfKillingApplication.ts'),
		)};\n`,
	);
	database = await createIsolatedPostgres('killed_worker');
	sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });
	await createFrameworkSchemaMigration('0001_framework').up(sql);
	environment = {
		...process.env,
		APP_ENV: 'test',
		APP_DATABASE_URL: database.url,
		DATABASE_URL: database.url,
		QUEUE_DRIVER: 'redis',
		QUEUE_VISIBILITY_MS: '1500',
		APP_KEY_PREFIX: prefix,
	};
});

afterAll(async () => {
	const redis = new RedisClient(process.env.REDIS_URL);

	const keys = await redis.keys(`${prefix}*`);

	if (keys.length) {
		await redis.del(...keys);
	}

	redis.close();
	await sql?.close();
	await database?.drop();
	await rm(root, { recursive: true, force: true });
});

const WORKERS = [
	{
		command: 'queue:work',
		starts: ['attempt 1', 'attempt 2'],
		async send(app) {
			await app.context.container.resolve(QUEUE_TOKEN).dispatch(new SelfKillingJob(), {});
		},
		/** Another worker takes the job once its visibility timeout is over. */
		async expire() {},
		recorded: () => sql`SELECT split_part(exception, chr(10), 1) AS reason FROM failed_job`,
		reason: 'Worker did not record its last attempt',
	},
	{
		command: 'outbox:work',
		starts: ['delivery', 'delivery'],
		async send(app) {
			await app.invoke({ kind: 'command' }, ({ database }) =>
				database.transaction((tx) => app.outbox.publish(tx, EVENT, {})),
			);
			await sql`UPDATE strata_outbox_delivery SET max_attempts = 2`;
		},
		async expire() {
			await sql`UPDATE strata_outbox_delivery SET lease_until = 0`;
		},
		recorded: () =>
			sql`SELECT error_code AS reason FROM strata_outbox_delivery WHERE status = 'failed'`,
		reason: 'attempts_exhausted',
	},
] satisfies readonly {
	command: string;
	starts: string[];
	send(app: Awaited<ReturnType<typeof bootApplication>>): Promise<void>;
	expire(): Promise<void>;
	recorded(): PromiseLike<{ reason: string }[]>;
	reason: string;
}[];

for (const { command, starts, send, expire, recorded, reason } of WORKERS) {
	redisTest(`${command} records work that ends its process, after its last attempt`, async () => {
		const file = join(root, `${command.replace(':', '-')}.log`);

		const started = async () => (await readFile(file, 'utf8')).trim().split('\n');

		const worker = () =>
			Bun.spawn([process.execPath, cli, command], {
				cwd: root,
				env: { ...environment, STARTS_FILE: file },
				stdout: 'ignore',
				stderr: 'inherit',
			});

		const app = await bootApplication(selfKillingApplication, {
			root,
			mode: 'command',
			migrate: false,
			environment,
		});

		try {
			await send(app);
		} finally {
			await app.application.stop();
		}

		for (const attempt of starts.keys()) {
			const killed = worker();

			await killed.exited;
			expect(killed.signalCode).toBe('SIGKILL');
			expect(await started()).toEqual(starts.slice(0, attempt + 1));
			expect(await recorded()).toHaveLength(0);
			await expire();
		}

		const last = worker();

		try {
			while (!(await recorded()).length && last.exitCode === null && last.signalCode === null) {
				await Bun.sleep(50);
			}

			expect(await started()).toEqual(starts);
			expect((await recorded()).map((row) => row.reason)).toEqual([reason]);
			last.kill('SIGTERM');
			expect(await last.exited).toBe(0);
		} finally {
			last.kill('SIGKILL');
		}
	});
}
