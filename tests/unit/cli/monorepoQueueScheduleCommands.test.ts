import { afterEach, describe, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resetDnsLookupForTests, setDnsLookupForTests } from '@getstrata/core/testing';
import { SQL } from 'bun';

import {
	queueFailedCommand,
	queueFlushFailedCommand,
	queueRetryCommand,
} from '../../../src/cli/commands/queueFailed';
import { queueWorkCommand } from '../../../src/cli/commands/queueWork';
import { scheduleRunCommand } from '../../../src/cli/commands/scheduleRun';
import { createIsolatedPostgres } from '../../helpers/isolatedPostgres';
import { restoreEnvVar } from '../../helpers/restoreEnv';

import { captureConsole } from './helpers';

const originalFetch = globalThis.fetch;

const originalCwd = process.cwd();

const restores: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	globalThis.fetch = originalFetch;
	resetDnsLookupForTests();
	while (restores.length) {
		await restores.pop()?.();
	}
});

/** A real PostgreSQL application database selected the same way the monorepo CLI selects it. */
async function postgresWorkspace(overrides: Record<string, string | undefined> = {}) {
	const directory = await mkdtemp(join(tmpdir(), 'strata-monorepo-queue-cli-'));

	const database = await createIsolatedPostgres('b5_monorepo_cli');

	await mkdir(join(directory, 'src/jobs'), { recursive: true });

	const changes: Record<string, string | undefined> = {
		APP_ENV: 'local',
		NODE_ENV: 'test',
		TENANCY_DRIVER: 'none',
		DATABASE_URL: database.url,
		APP_DATABASE_URL: database.url,
		DB_CONNECTION: 'pgsql',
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

	const native = new SQL({ url: database.url, max: 1 });

	// Restores run last in, first out: the connection closes before the database is dropped.
	restores.push(() => database.drop());
	restores.push(() => native.close());

	return {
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
			'CREATE TABLE failed_job(id BIGSERIAL PRIMARY KEY,job_name VARCHAR(255) NOT NULL,job_id TEXT,handoff TEXT,payload JSONB NOT NULL,exception TEXT NOT NULL,failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
		);

		expect((await captured(() => queueFailedCommand())).logs).toEqual(['No failed jobs.']);

		await db.exec(
			"INSERT INTO failed_job(job_name,payload,exception,failed_at) VALUES ('missing.job','{}','boom','2026-01-02T03:04:05.000Z')",
		);

		const listed = await captured(() => queueFailedCommand());

		expect(listed.logs).toHaveLength(1);
		expect(listed.logs[0]).toMatch(/^#1 missing\.job failed at /);

		await expect(queueRetryCommand('1')).rejects.toThrow('Unknown job "missing.job".');
		await expect(queueRetryCommand('0')).rejects.toThrow(
			'queue:retry requires a positive integer failed job id.',
		);

		expect((await captured(() => queueFlushFailedCommand())).logs).toEqual([
			'Removed 1 failed job(s).',
		]);
		expect(await db.all('SELECT id::int AS id FROM failed_job')).toEqual([]);
	});
});

describe('monorepo queue:work command', () => {
	test('fails closed without REDIS_URL before booting a worker', async () => {
		await postgresWorkspace({ REDIS_URL: undefined });

		await expect(queueWorkCommand()).rejects.toThrow('queue:work requires REDIS_URL to be set.');
	});
});

describe('monorepo schedule:run command', () => {
	async function auditWorkspace(tenancy: 'none' | 'rls') {
		const db = await postgresWorkspace({
			TENANCY_DRIVER: tenancy,
			FEATURE_SIEM_EXPORT: 'true',
			SIEM_EXPORT_URL: 'http://hooks.example.com/siem-schedule-run',
		});

		await db.exec(
			"CREATE TABLE audit_log (id BIGSERIAL PRIMARY KEY, user_id BIGINT, action TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id BIGINT, payload JSONB NOT NULL DEFAULT '{}', tenant_id BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), exported_at TIMESTAMPTZ, ip_address TEXT, user_agent TEXT, checksum TEXT, trace_id TEXT)",
		);
		await db.exec(
			"INSERT INTO audit_log (user_id,action,subject_type,subject_id,payload,tenant_id,created_at) VALUES (1,'task.created','task',7,'{}',1,CURRENT_TIMESTAMP)",
		);
		setDnsLookupForTests(async () => [{ address: '1.1.1.1', family: 4 }]);
		const delivered = mock(() => Promise.resolve(new Response('accepted', { status: 200 })));

		globalThis.fetch = delivered as unknown as typeof fetch;

		return { db, delivered };
	}

	for (const tenancy of ['none', 'rls'] as const) {
		test(`runs due tasks inside the booted application and exports pending audit logs under ${tenancy} tenancy`, async () => {
			const { db, delivered } = await auditWorkspace(tenancy);

			const output = await captured(() => scheduleRunCommand());

			expect(output.logs).toContain('Running scheduled task: heartbeat');
			expect(output.logs).toContain('Running scheduled task: audit-export');
			expect(output.errors).toEqual([]);
			expect(delivered).toHaveBeenCalledTimes(1);
			expect(await db.all('SELECT id::int AS id FROM audit_log WHERE exported_at IS NULL')).toEqual(
				[],
			);
		});
	}
});
