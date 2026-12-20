import { afterEach, describe, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '@getstrata/cli';
import { ensurePostgresAppRole } from '@getstrata/core/tenant/enableTenantRls';
import { SQL } from 'bun';

import {
	queueFailedCommand,
	queueFlushFailedCommand,
	queueRetryCommand,
} from '../../../src/cli/commands/queueFailed';
import { queueWorkCommand } from '../../../src/cli/commands/queueWork';
import { commands, contracts } from '../../../src/cli/register';
import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { createIsolatedPostgres } from '../../helpers/isolatedPostgres';
import { createOperationsRole } from '../../helpers/operationsRole';
import { useRepositoryAppFeatures } from '../../helpers/repositoryAppFeatures';
import { restoreEnvVar } from '../../helpers/restoreEnv';
import { captureConsole } from '../../unit/cli/helpers';

useRepositoryAppFeatures();

const originalFetch = globalThis.fetch;

const originalCwd = process.cwd();

const restores: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	globalThis.fetch = originalFetch;
	while (restores.length) {
		await restores.pop()?.();
	}
});

/** A real PostgreSQL application database selected the same way the monorepo CLI selects it. */
async function postgresWorkspace(overrides: Record<string, string | undefined> = {}) {
	const directory = await mkdtemp(join(tmpdir(), 'strata-monorepo-queue-cli-'));

	const database = await createIsolatedPostgres('b5_monorepo_cli');

	await mkdir(join(directory, 'src/jobs'), { recursive: true });

	const role =
		overrides.TENANCY_DRIVER === 'rls'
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
		TENANCY_DRIVER: 'none',
		DATABASE_URL: runtimeUrl.href,
		APP_DATABASE_URL: runtimeUrl.href,
		OPERATIONS_DATABASE_URL: undefined,
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		APP_KEY_PREFIX: `monorepo-cli-${crypto.randomUUID()}`,
		OTEL_SDK_DISABLED: 'true',
		FEATURE_SIEM_EXPORT: 'false',
		SIEM_EXPORT_URL: undefined,
		SCHEDULER_COORDINATION: 'single-runner',
		SESSION_SECRET: 'monorepo-queue-cli-fixture-secret-32-chars',
		...overrides,
	};

	const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));

	for (const [key, value] of Object.entries(changes)) {
		restoreEnvVar(key, value);
	}

	process.chdir(directory);
	restores.push(async () => {
		process.chdir(originalCwd);
		for (const [key, value] of Object.entries(previous)) {
			restoreEnvVar(key, value);
		}

		await rm(directory, { recursive: true, force: true });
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

async function captured(run: () => void | Promise<void>) {
	const output = captureConsole();

	try {
		await run();
	} finally {
		output.restore();
	}

	return output;
}

describe('monorepo queue:failed commands', () => {
	test('list, flush and retry boot the selected PostgreSQL application and stop it', async () => {
		const db = await postgresWorkspace();

		await db.exec(
			'CREATE TABLE failed_job(id BIGSERIAL PRIMARY KEY,job_name VARCHAR(255) NOT NULL,job_id TEXT,handoff TEXT,delivery_key TEXT UNIQUE,payload JSONB NOT NULL,exception TEXT NOT NULL,failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
		);

		expect((await captured(() => queueFailedCommand())).logs).toEqual(['No failed jobs.']);

		await db.exec(
			"INSERT INTO failed_job(job_name,job_id,payload,exception,failed_at) VALUES ('missing.job','missing-1','{}','boom','2026-01-02T03:04:05.000Z')",
		);

		const listed = await captured(() => queueFailedCommand());

		expect(listed.logs).toHaveLength(1);
		expect(listed.logs[0]).toMatch(/^#1 missing\.job failed at /);

		await expect(queueRetryCommand('1')).rejects.toThrow('Unknown job "missing.job".');
		await expect(queueRetryCommand('0')).rejects.toThrow(
			'queue:retry requires a positive integer failed job id.',
		);

		await expect(queueFlushFailedCommand()).rejects.toThrow('--force');
		expect(await db.all('SELECT id::int AS id FROM failed_job')).toEqual([{ id: 1 }]);
		expect((await captured(() => queueFlushFailedCommand('--force'))).logs).toEqual([
			'Removed 1 failed job(s).',
		]);
		expect(await db.all('SELECT id::int AS id FROM failed_job')).toEqual([]);
	});

	test('shows the bounded reason for a selected BIGINT row with an explicit local option', async () => {
		const db = await postgresWorkspace();

		await db.exec(`CREATE TABLE failed_job(id BIGSERIAL PRIMARY KEY,job_name VARCHAR(255) NOT NULL,job_id TEXT,handoff TEXT,delivery_key TEXT UNIQUE,payload JSONB NOT NULL,exception TEXT NOT NULL,failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
			INSERT INTO failed_job(id,job_name,job_id,payload,exception,failed_at) VALUES
			(9223372036854775807,'orders.confirm','confirm-id','{"value":"private-payload"}',
			 'Job handler failed' || chr(10) || 'Error: Local failure' || chr(27) || chr(8238) || repeat('x', 500) || chr(10) || 'private stack',
			 '2026-01-02T03:04:05.000Z');`);

		const listed = await captured(() => queueFailedCommand());

		const status =
			'#9223372036854775807 orders.confirm failed at 2026-01-02T03:04:05.000Z [confirm-id] Job handler failed';

		expect(listed.logs).toEqual([status]);
		const detail = await captured(async () => {
			expect(
				await runCli({
					commands,
					contracts,
					allowBuiltinOverrides: true,
					exitProcess: false,
					argv: ['queue:failed', '9223372036854775807', '--show-reason'],
				}),
			).toBe(0);
		});

		const prefix = 'Error: Local failure  ';

		expect(detail.logs).toEqual([status, `${prefix}${'x'.repeat(240 - prefix.length)}…`]);
		await expect(queueFailedCommand('42', '--show-reason')).rejects.toThrow(
			'Failed job 42 not found.',
		);
		expect(await db.all('SELECT id::text AS id FROM failed_job')).toEqual([
			{ id: '9223372036854775807' },
		]);
	});
});

describe('monorepo queue:work command', () => {
	test('fails closed without REDIS_URL before booting a worker', async () => {
		await postgresWorkspace({ REDIS_URL: undefined });

		await expect(queueWorkCommand()).rejects.toThrow('queue:work requires REDIS_URL.');
	});
});

describe('monorepo schedule:run command', () => {
	async function auditWorkspace(tenancy: 'none' | 'rls') {
		const db = await postgresWorkspace({
			TENANCY_DRIVER: tenancy,
			FEATURE_SIEM_EXPORT: 'true',
			SIEM_EXPORT_URL: 'http://1.1.1.1/siem-schedule-run',
		});

		await db.exec(
			"CREATE TABLE audit_log (id BIGSERIAL PRIMARY KEY, user_id BIGINT, action TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id BIGINT, payload JSONB NOT NULL DEFAULT '{}', tenant_id INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), exported_at TIMESTAMPTZ, exported_by TEXT, ip_address TEXT, user_agent TEXT, checksum TEXT, trace_id TEXT)",
		);
		await db.exec(
			"INSERT INTO audit_log (user_id,action,subject_type,subject_id,payload,tenant_id,created_at) VALUES (1,'task.created','task',7,'{}',1,CURRENT_TIMESTAMP)",
		);

		if (tenancy === 'rls') {
			await db.exec(`ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
				ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
				CREATE POLICY audit_tenant ON audit_log USING
					(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::bigint);
				CREATE FUNCTION stamp_export_role() RETURNS trigger LANGUAGE plpgsql AS
					$$ BEGIN NEW.exported_by=current_user; RETURN NEW; END $$;
				CREATE TRIGGER stamp_export_role BEFORE UPDATE OF exported_at ON audit_log
					FOR EACH ROW EXECUTE FUNCTION stamp_export_role()`);
			expect(await db.runtimeAll('SELECT id FROM audit_log')).toEqual([]);
		}

		const delivered = mock(
			async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				expect(init?.method).toBe('POST');
				expect(JSON.parse(String(init?.body))).toMatchObject({
					events: [{ action: 'task.created', tenant_id: 1 }],
				});

				return new Response('accepted', { status: 200 });
			},
		);

		globalThis.fetch = delivered as unknown as typeof fetch;

		return { db, delivered };
	}

	test('the registered list command reports the audit export schedule without exporting', async () => {
		const { db, delivered } = await auditWorkspace('none');

		const output = await captured(async () => {
			expect(
				await runCli({
					argv: ['schedule:list'],
					commands,
					contracts,
					allowBuiltinOverrides: true,
					exitProcess: false,
				}),
			).toBe(0);
		});

		expect(output.logs).toEqual([expect.stringMatching(/^audit-export .* next \d{4}-/)]);
		expect(output.errors).toEqual([]);
		expect(delivered).not.toHaveBeenCalled();
		expect(await db.all('SELECT id::int AS id FROM audit_log WHERE exported_at IS NULL')).toEqual([
			{ id: 1 },
		]);
	});

	for (const tenancy of ['none', 'rls'] as const) {
		test(`runs due tasks inside the booted application and exports pending audit logs under ${tenancy} tenancy`, async () => {
			const { db, delivered } = await auditWorkspace(tenancy);

			const output = await captured(async () => {
				const loadSchedule = commands['schedule:run'];

				if (!loadSchedule) {
					throw new Error('The monorepo CLI must register schedule:run.');
				}

				const run = await loadSchedule();

				await run();
			});

			expect(output.logs).not.toContain('Running scheduled task: heartbeat');
			expect(output.logs).toContain('Running scheduled task: audit-export');
			expect(output.errors).toEqual([]);
			expect(delivered).toHaveBeenCalledTimes(1);
			expect(await db.all('SELECT id::int AS id FROM audit_log WHERE exported_at IS NULL')).toEqual(
				[],
			);

			if (tenancy === 'rls') {
				expect(await db.all('SELECT exported_by FROM audit_log')).toEqual([
					{ exported_by: db.operationsRole },
				]);
				expect(await db.runtimeAll('SELECT id FROM audit_log')).toEqual([]);
			}
		});
	}
});
