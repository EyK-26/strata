import { afterEach, describe, expect, mock, test } from 'bun:test';

import { SQL } from 'bun';

import { runCli } from '#cli/runCli';

import {
	FAILED_JOB_STATEMENT,
	SCHEDULED_RUN_STATEMENT,
} from '../../../src/core/database/migrations/frameworkSchema';
import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { createIsolatedPostgres } from '../../helpers/isolatedPostgres';
import { createOperationsRole } from '../../helpers/operationsRole';
import { ensurePostgresAppRole } from '../../helpers/postgresAppRole';
import { createQueueApplicationRoot } from '../../helpers/queueApplication';
import { restoreEnvVar } from '../../helpers/restoreEnv';
import { captureConsole } from '../../unit/cli/helpers';

const originalFetch = globalThis.fetch;

const restores: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	globalThis.fetch = originalFetch;
	while (restores.length) {
		await restores.pop()?.();
	}
});

/** The queue application on its own PostgreSQL database, selected through the environment. */
async function postgresWorkspace(
	overrides: Record<string, string | undefined> = {},
	workspaces?: true,
) {
	const app = await createQueueApplicationRoot(workspaces);

	const database = await createIsolatedPostgres('queue_commands');

	const role = workspaces
		? `schedule_main_${crypto.randomUUID().replaceAll('-', '').slice(0, 18)}`
		: undefined;

	const password = crypto.randomUUID().replaceAll('-', '');

	const runtimeUrl = new URL(database.url);

	if (role) {
		runtimeUrl.username = role;
		runtimeUrl.password = password;
	}

	let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

	const changes: Record<string, string | undefined> = {
		APP_ENV: 'local',
		NODE_ENV: 'test',
		DATABASE_URL: runtimeUrl.href,
		APP_DATABASE_URL: runtimeUrl.href,
		OPERATIONS_DATABASE_URL: undefined,
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		APP_KEY_PREFIX: `queue-cli-${crypto.randomUUID()}`,
		OTEL_SDK_DISABLED: 'true',
		FEATURE_SIEM_EXPORT: 'false',
		SIEM_EXPORT_URL: undefined,
		SESSION_SECRET: 'queue-commands-session-secret-32-characters',
		...overrides,
	};

	const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));

	for (const [key, value] of Object.entries(changes)) {
		restoreEnvVar(key, value);
	}

	restores.push(async () => {
		for (const [key, value] of Object.entries(previous)) {
			restoreEnvVar(key, value);
		}

		await app.remove();
	});

	const native = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

	// Restores run last in, first out: pools close, database drops, then owned roles drop.
	restores.push(async () => {
		if (role) {
			const controlUrl = new URL(database.url);

			controlUrl.pathname = '/postgres';
			const control = new SQL({ ...postgresUrlOptions(controlUrl.href), max: 1 });

			try {
				await control.unsafe(`DROP ROLE IF EXISTS ${role}`);
			} finally {
				await control.close();
			}
		}
	});
	restores.push(async () => {
		await operations?.drop();
	});
	restores.push(() => database.drop());
	restores.push(() => native.close());

	if (role) {
		await ensurePostgresAppRole(native, { database: database.name, role, password });
		operations = await createOperationsRole(database.url);
		restoreEnvVar('OPERATIONS_DATABASE_URL', operations.url);
	}

	const runtime = role ? new SQL({ ...postgresUrlOptions(runtimeUrl.href), max: 1 }) : native;

	if (runtime !== native) {
		restores.push(() => runtime.close());
		const [identity] = await runtime.unsafe(
			'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
		);

		expect(identity).toEqual({ rolsuper: false, rolbypassrls: false });
	}

	return {
		/** Runs `bun strata <argv>` in the application. */
		async strata(...argv: string[]) {
			const output = captureConsole();

			try {
				const code = await runCli(argv, { cwd: app.root });

				return { code, logs: output.logs, errors: output.errors.join('\n') };
			} finally {
				output.restore();
			}
		},
		operationsRole: operations?.role,
		runtimeAll(sql: string) {
			return runtime.unsafe(sql);
		},
		async exec(sql: string) {
			await native.unsafe(sql);
		},
		all(sql: string) {
			return native.unsafe(sql);
		},
	};
}

describe('queue:failed commands', () => {
	test('list, retry and flush boot the application on its PostgreSQL database', async () => {
		const db = await postgresWorkspace();

		await db.exec(FAILED_JOB_STATEMENT);
		expect((await db.strata('queue:failed')).logs).toEqual(['No failed jobs.']);

		await db.exec(
			"INSERT INTO failed_job(job_name,job_id,payload,exception,failed_at) VALUES ('missing.job','missing-1','{}','boom','2026-01-02T03:04:05.000Z')",
		);

		const listed = await db.strata('queue:failed');

		expect(listed.logs).toHaveLength(1);
		expect(listed.logs[0]).toMatch(/\n {2}1 +missing\.job +2026-01-02T03:04:05\.000Z /);

		const retried = await db.strata('queue:retry', '1');

		expect(retried.code).toBe(1);
		expect(retried.errors).toContain('Unknown job "missing.job".');
		expect((await db.strata('queue:flush-failed')).errors).toContain('--force');
		expect(await db.all('SELECT id::int AS id FROM failed_job')).toEqual([{ id: 1 }]);
		expect((await db.strata('queue:flush-failed', '--force')).logs).toEqual([
			'Removed 1 failed job(s).',
		]);
		expect(await db.all('SELECT id::int AS id FROM failed_job')).toEqual([]);
	});

	test('shows the bounded reason for the row of the largest id, and refuses a larger one', async () => {
		const db = await postgresWorkspace();

		await db.exec(`${FAILED_JOB_STATEMENT};
			INSERT INTO failed_job(id,job_name,job_id,payload,exception,failed_at) VALUES
			(2147483647,'orders.confirm','confirm-id','{"value":"private-payload"}',
			 'Job handler failed' || chr(10) || 'Error: Local failure' || chr(27) || chr(8238) || repeat('x', 500) || chr(10) || 'private stack',
			 '2026-01-02T03:04:05.000Z');`);

		const status =
			'#2147483647 orders.confirm failed at 2026-01-02T03:04:05.000Z [confirm-id] Job handler failed';

		expect(JSON.parse((await db.strata('queue:failed', '--json')).logs.join(''))).toEqual([
			{
				id: '2147483647',
				job: 'orders.confirm',
				failedAt: '2026-01-02T03:04:05.000Z',
				jobId: 'confirm-id',
				reason: 'Job handler failed',
			},
		]);
		const detail = await db.strata('queue:failed', '2147483647');

		const prefix = 'Error: Local failure  ';

		expect(detail.code).toBe(0);
		expect(detail.logs).toEqual([
			status,
			'The failure message can hold personal data:',
			`${prefix}${'x'.repeat(240 - prefix.length)}…`,
		]);
		expect((await db.strata('queue:failed', '42')).errors).toContain('Failed job 42 not found.');

		for (const id of ['2147483648', '9223372036854775807', '0', '01', '1e2', '1.0']) {
			expect((await db.strata('queue:failed', id)).errors).toContain(
				'queue:failed takes the id of a failed job, from 1 to 2147483647.',
			);
			expect((await db.strata('queue:retry', id)).errors).toContain(
				'queue:retry takes the id of a failed job, from 1 to 2147483647, or all.',
			);
		}

		expect(await db.all('SELECT id::text AS id FROM failed_job')).toEqual([{ id: '2147483647' }]);
	});
});

describe('queue:work command', () => {
	test('fails without REDIS_URL before booting a worker', async () => {
		const db = await postgresWorkspace({ QUEUE_DRIVER: 'redis', REDIS_URL: undefined });

		const result = await db.strata('queue:work');

		expect(result.code).toBe(1);
		expect(result.errors).toContain('requires REDIS_URL');
	});
});

describe('schedule commands', () => {
	async function auditWorkspace(workspaces?: true) {
		const db = await postgresWorkspace(
			{ FEATURE_SIEM_EXPORT: 'true', SIEM_EXPORT_URL: 'http://1.1.1.1/siem-schedule-run' },
			workspaces,
		);

		await db.exec(SCHEDULED_RUN_STATEMENT);

		await db.exec(
			"CREATE TABLE audit_log (id BIGSERIAL PRIMARY KEY, user_id BIGINT, action TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id BIGINT, payload JSONB NOT NULL DEFAULT '{}', workspace_id INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), exported_at TIMESTAMPTZ, exported_by TEXT, ip_address TEXT, user_agent TEXT, checksum TEXT, trace_id TEXT)",
		);
		await db.exec(
			"INSERT INTO audit_log (user_id,action,subject_type,subject_id,payload,workspace_id,created_at) VALUES (1,'task.created','task',7,'{}',1,CURRENT_TIMESTAMP)",
		);

		if (workspaces) {
			await db.exec(`ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
				ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
				CREATE POLICY audit_workspace ON audit_log USING
					(workspace_id=NULLIF(current_setting('app.workspace_id',true),'')::bigint);
				CREATE FUNCTION stamp_export_role() RETURNS trigger LANGUAGE plpgsql AS
					$$ BEGIN NEW.exported_by=current_user; RETURN NEW; END $$;
				CREATE TRIGGER stamp_export_role BEFORE UPDATE OF exported_at ON audit_log
					FOR EACH ROW EXECUTE FUNCTION stamp_export_role()`);
			expect(await db.runtimeAll('SELECT id FROM audit_log')).toEqual([]);

			// Every quarter of an hour the schedule also removes expired credentials.
			for (const table of [
				'auth_one_time_tokens',
				'sessions',
				'api_tokens',
				'auth_passkey_challenges',
			]) {
				await db.exec(
					`CREATE TABLE ${table} (id BIGSERIAL PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL);
					ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
					ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
				);
			}

			// As after `migrate`: the claims belong to the operations login.
			const [login] = await db.runtimeAll('SELECT current_user AS role');

			await db.exec(`REVOKE ALL ON scheduled_run FROM ${login?.role}`);
		}

		const delivered = mock(
			async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				expect(init?.method).toBe('POST');
				expect(JSON.parse(String(init?.body))).toMatchObject({
					events: [{ action: 'task.created', workspace_id: 1 }],
				});

				return new Response('accepted', { status: 200 });
			},
		);

		globalThis.fetch = delivered as unknown as typeof fetch;

		return { db, delivered };
	}

	test('schedule:list reports each schedule without running any', async () => {
		const { db, delivered } = await auditWorkspace();

		const output = await db.strata('schedule:list', '--json');

		expect(output.code).toBe(0);
		expect(JSON.parse(output.logs.join(''))).toEqual([
			{ name: 'audit-export', expression: '* * * * *', next: expect.stringMatching(/^\d{4}-/) },
			{ name: 'prune', expression: '17 3 * * *', next: expect.stringMatching(/^\d{4}-/) },
			{ name: 'record-run', expression: '* * * * *', next: expect.stringMatching(/^\d{4}-/) },
		]);
		expect(output.errors).toBe('');
		expect(delivered).not.toHaveBeenCalled();
		expect(await db.all('SELECT id::int AS id FROM audit_log WHERE exported_at IS NULL')).toEqual([
			{ id: 1 },
		]);
	});

	for (const workspaces of [undefined, true] as const) {
		test(`schedule:run runs the due tasks and exports pending audit logs ${workspaces ? 'with' : 'without'} workspaces`, async () => {
			const { db, delivered } = await auditWorkspace(workspaces);

			const output = await db.strata('schedule:run');

			expect(output.errors).toBe('');
			expect(output.logs).toContain('Running scheduled task: audit-export');
			expect(output.logs).toContain('record-run ran');
			expect(delivered).toHaveBeenCalledTimes(1);
			expect(await db.all('SELECT id::int AS id FROM audit_log WHERE exported_at IS NULL')).toEqual(
				[],
			);

			if (workspaces) {
				expect(await db.all('SELECT exported_by FROM audit_log')).toEqual([
					{ exported_by: db.operationsRole },
				]);
				expect(await db.runtimeAll('SELECT id FROM audit_log')).toEqual([]);
			}
		});
	}
});
