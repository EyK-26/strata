import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';

import { RedisClient } from 'bun';

import { InvalidateCacheTagsJob } from '#core/jobs/invalidateCacheTagsJob';
import { serializeQueueJobEnvelope } from '#core/queue/jobEnvelope';
import { streamDeadLetterKey } from '#core/queue/redisStreamsProtocol';

import { createGeneratedCliApp } from '../../helpers/generatedCliApp';
import { writeSourceTsconfig } from '../../helpers/sourceTsconfig';

const HINT = 'Run the command again with --verbose to print the underlying error.';

let app: Awaited<ReturnType<typeof createGeneratedCliApp>>;

beforeAll(async () => {
	app = await createGeneratedCliApp();
	// `start` launches its server as a child without the override; it reads this file.
	await writeSourceTsconfig(join(app.directory, 'tsconfig.json'));
	// outbox:work claims nothing, so reads no table, without a registered listener.
	await Bun.write(
		join(app.directory, 'src/listeners/probe.ts'),
		`import { defineDurableListener } from "#bootstrap/listeners";
export default defineDurableListener({ name: "probe", event: "probe.created", handle() {} });
`,
	);
});

afterAll(async () => {
	await app?.close();
});

/** Run `work` while the operations login may read the failed-job table. */
async function withFailedJobRead(work: () => Promise<void>) {
	await app.admin(`GRANT SELECT ON public.failed_job TO ${app.roles.operations}`);
	try {
		await work();
	} finally {
		await app.admin(`REVOKE SELECT ON public.failed_job FROM ${app.roles.operations}`);
	}
}

/** Run a command that must fail, and check that no configured password reached the output. */
async function failing(args: string[], env: Record<string, string> = {}) {
	const result = await app.strata(args, { env, stdin: 'a-long-private-password-1234\n' });

	const text = `${result.stdout}${result.stderr}`;

	expect(result.code).not.toBe(0);

	for (const secret of [...Object.values(app.passwords), 'wr0ng-secret']) {
		expect(text).not.toContain(secret);
	}

	return result.stderr;
}

const withPassword = (url: string | undefined, port?: string) => {
	const changed = new URL(url ?? '');

	changed.password = 'wr0ng-secret';
	changed.port = port ?? changed.port;

	return changed.href;
};

test.each([
	['workspace:create main', 'workspaces'],
	['outbox:failed', 'strata_outbox_delivery'],
	['outbox:work', 'strata_outbox_delivery'],
	['queue:monitor', 'failed_job'],
	['queue:failed', 'failed_job'],
	['prune', 'auth_one_time_tokens'],
	[
		'auth:provision-admin --email a@example.test --name Admin --password-stdin --workspace 1',
		'initial_admin_provisioning',
	],
])('%s names the table and login an operations grant is missing for', async (command, table) => {
	const stderr = await failing(command.split(' '));

	expect(stderr).toContain(`permission denied for table ${table} (SQLSTATE 42501)`);
	expect(stderr).toContain(`login "${app.roles.operations}" (OPERATIONS_DATABASE_URL)`);
	expect(stderr).toContain('PostgreSQL provisioning guide');
	expect(stderr).toContain(HINT);
});

test.each(['migrate:status', 'migrate'])(
	'%s says which database login was rejected',
	async (command) => {
		const stderr = await failing([command], {
			MIGRATION_DATABASE_URL: withPassword(app.env.MIGRATION_DATABASE_URL),
		});

		expect(stderr).toMatch(/PostgreSQL rejected the login "\w+" \(MIGRATION_DATABASE_URL\)/);
	},
);

test('database and Redis refusals say which service', async () => {
	const unreachable = await failing(['migrate:status'], {
		MIGRATION_DATABASE_URL: withPassword(app.env.MIGRATION_DATABASE_URL, '1'),
	});

	expect(unreachable).toContain('Cannot connect to PostgreSQL.');
	const rejected = await failing(['queue:monitor'], {
		OPERATIONS_DATABASE_URL: withPassword(app.env.OPERATIONS_DATABASE_URL),
	});

	expect(rejected).toContain(`OPERATIONS_DATABASE_URL login "${app.roles.operations}"`);
	expect(rejected).toContain('SQLSTATE 28P01');

	for (const command of ['queue:monitor', 'workspace:create main']) {
		const redis = await failing(command.split(' '), {
			REDIS_URL: withPassword(app.env.REDIS_URL),
		});

		expect(redis).toContain('Redis rejected REDIS_URL configuration');
	}
});

test.each(['start', 'queue:work'])(
	'%s says what to change when the runtime login gets no connection',
	async (command) => {
		await app.admin(`ALTER ROLE ${app.roles.runtime} CONNECTION LIMIT 0`);
		try {
			expect(await failing([command], { PORT: '0' })).toStartWith(
				`too many connections for role "${app.roles.runtime}"\nPostgreSQL has no free connection. Lower DB_POOL_MAX or raise max_connections.\n`,
			);
		} finally {
			await app.admin(`ALTER ROLE ${app.roles.runtime} CONNECTION LIMIT -1`);
		}
	},
);

test('a worker whose Redis user may not run scripts says that a right is missing', async () => {
	const redis = new RedisClient(app.env.REDIS_URL);

	const user = `cli-${crypto.randomUUID()}`;

	const limited = new URL(withPassword(app.env.REDIS_URL));

	limited.username = user;

	try {
		await redis.send('ACL', [
			'SETUSER',
			user,
			'on',
			`>${limited.password}`,
			'~*',
			'+@all',
			'-eval',
			'-evalsha',
		]);
		await withFailedJobRead(async () => {
			expect(await failing(['queue:work'], { REDIS_URL: limited.href })).toContain(
				'\nRedis refuses a command or a key to the user of REDIS_URL. Grant the rights that the deployment guide lists.\n',
			);
		});
	} finally {
		await redis.send('ACL', ['DELUSER', user]);
		redis.close();
	}
});

test('a recovery whose records are refused names the missing grant and keeps the messages', async () => {
	const redis = new RedisClient(app.env.REDIS_URL);

	const key = streamDeadLetterKey(`${app.env.APP_KEY_PREFIX}:queue:default`);

	try {
		for (const sourceId of ['1-0', '2-0']) {
			await redis.send('XADD', [
				key,
				'*',
				'sourceId',
				sourceId,
				'payload',
				serializeQueueJobEnvelope({
					name: InvalidateCacheTagsJob.jobName,
					jobId: crypto.randomUUID(),
					attempts: 0,
					payload: { tags: ['orders'] },
				}),
				'reason',
				'QUEUE_FAILURE_STORAGE_UNAVAILABLE',
			]);
		}

		await withFailedJobRead(async () => {
			const stderr = await failing(['queue:recover-quarantined', '--force']);

			expect(stderr).toStartWith(
				`2 quarantined message(s) could not be recorded as failed jobs.\nPostgreSQL permission denied for table failed_job (SQLSTATE 42501): the login "${app.roles.operations}" (OPERATIONS_DATABASE_URL) lacks a required privilege. Grant it as described in `,
			);
			expect(stderr).toContain(HINT);
		});
		expect(await redis.send('XLEN', [key])).toBe(2);
	} finally {
		await redis.del(key);
		redis.close();
	}
});

test('doctor warns for the grants the operations login lacks and exits successfully', async () => {
	const result = await app.strata(['doctor', '--json']);

	expect(result.code).toBe(0);
	const report = JSON.parse(result.stdout);

	expect(report.ready).toBe(true);
	const problems = report.checks.filter((check: { status: string }) => check.status !== 'ok');

	// The tables of this application's own schedule, events and pruning, and no others.
	expect(problems[0]).toMatchObject({ name: 'table-rights', status: 'warning', readiness: false });
	expect(problems[0].reason).toStartWith(
		`Login "${app.roles.operations}" lacks SELECT, INSERT, UPDATE on public.scheduled_run; SELECT, UPDATE on public.strata_outbox_delivery; `,
	);
	expect(problems[0].reason).toContain('SELECT, UPDATE, DELETE on public.strata_outbox_event');
	expect(problems[0].reason).not.toContain('webhook_deliveries');
	// The failed-jobs check below names that table, once.
	expect(problems[0].reason).not.toContain('failed_job');
	expect(problems.slice(1)).toEqual([
		{
			name: 'failed-jobs',
			status: 'warning',
			readiness: false,
			reason: `Login "${app.roles.operations}" lacks SELECT, INSERT, UPDATE, DELETE on public.failed_job and USAGE on public.failed_job_id_seq, so failed jobs cannot be fully recorded, replayed or pruned.`,
			fix: expect.stringContaining('PostgreSQL provisioning guide'),
		},
	]);
});

test('doctor fails for a model table the runtime login cannot read', async () => {
	await app.admin(`REVOKE SELECT ON public.users FROM ${app.roles.runtime}`);
	try {
		const result = await app.strata(['doctor']);

		expect(result.code).toBe(1);
		expect(result.stdout).toContain(
			`failed  models: login "${app.roles.runtime}" lacks SELECT on public.users.`,
		);
	} finally {
		await app.admin(`GRANT SELECT ON public.users TO ${app.roles.runtime}`);
	}
});

test('a renamed column says the schema is behind', async () => {
	await app.admin('ALTER TABLE public.failed_job RENAME COLUMN failed_at TO failed_on');
	try {
		await withFailedJobRead(async () => {
			const stderr = await failing(['queue:failed']);

			expect(stderr).toContain('The database schema is behind the application');
			expect(stderr).toContain('(SQLSTATE 42703)');
		});
	} finally {
		await app.admin('ALTER TABLE public.failed_job RENAME COLUMN failed_on TO failed_at');
	}
});

test.each([
	['migrate:status', ['MIGRATION_DATABASE_URL']],
	[
		'migrate',
		['APP_DATABASE_URL', 'DATABASE_URL', 'MIGRATION_DATABASE_URL', 'OPERATIONS_DATABASE_URL'],
	],
])('%s says PostgreSQL cannot be reached', async (command, settings) => {
	const stderr = await failing(
		[command],
		Object.fromEntries(settings.map((setting) => [setting, withPassword(app.env[setting], '1')])),
	);

	expect(stderr).toContain('Cannot connect to PostgreSQL.');
	expect(stderr).toContain(HINT);
});

test('queue:monitor says Redis cannot be reached', async () => {
	await withFailedJobRead(async () => {
		const stderr = await failing(['queue:monitor'], {
			REDIS_URL: withPassword(app.env.REDIS_URL, '1'),
		});

		expect(stderr).toContain('Cannot connect to Redis.');
	});
});

test.each(['migrate', 'migrate:status', 'migrate:rollback', 'migrate:fresh'])(
	'%s --test names the test database login',
	async (command) => {
		const target = (setting: string) => {
			const url = new URL(app.env[setting] ?? '');

			url.pathname = `${url.pathname}_test`;

			return url;
		};

		const owner = target('MIGRATION_DATABASE_URL');

		owner.username = 'absent_test_owner';
		owner.password = 'wr0ng-secret';
		const stderr = await failing([command, '--test'], {
			TEST_DATABASE_URL: target('APP_DATABASE_URL').href,
			TEST_MIGRATION_DATABASE_URL: owner.href,
			TEST_OPERATIONS_DATABASE_URL: target('OPERATIONS_DATABASE_URL').href,
		});

		expect(stderr).toContain('PostgreSQL rejected the login "absent_test_owner"');
	},
);

test('a command that cannot boot says what is wrong, and --verbose shows the error', async () => {
	const broken = { APP_URL: 'not a url' };

	const stderr = await failing(['about'], broken);

	expect(stderr).toBe('APP_URL must be an HTTP(S) URL without credentials.\n');
	expect(await failing(['about', '--verbose'], broken)).toContain('TypeError');
});

test.each([
	['migrate:status', 'MIGRATION_DATABASE_URL'],
	['queue:monitor', 'OPERATIONS_DATABASE_URL'],
	['doctor', 'OPERATIONS_DATABASE_URL'],
	['queue:monitor', 'REDIS_URL'],
])('%s --verbose prints no password of %s', async (command, setting) => {
	// `failing` rejects any password in either stream.
	const output = await failing([command, '--verbose'], {
		[setting]: withPassword(app.env[setting]),
	});

	if (command !== 'doctor') {
		expect(output).toMatch(/ERR_(POSTGRES|REDIS)|password authentication failed/);
	}
});

// Last: it leaves the database without the table.
test('a missing table says the schema is behind', async () => {
	await app.admin('DROP TABLE public.failed_job CASCADE');

	for (const command of ['queue:monitor', 'queue:failed']) {
		const stderr = await failing([command]);

		expect(stderr).toContain('The database schema is behind the application');
		expect(stderr).toContain('relation "failed_job" does not exist (SQLSTATE 42P01)');
	}
});
