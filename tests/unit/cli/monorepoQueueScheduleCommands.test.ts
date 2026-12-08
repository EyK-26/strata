import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resetDnsLookupForTests, setDnsLookupForTests } from '@getstrata/core/testing';

import {
	queueFailedCommand,
	queueFlushFailedCommand,
	queueRetryCommand,
} from '../../../src/cli/commands/queueFailed';
import { queueWorkCommand } from '../../../src/cli/commands/queueWork';
import { scheduleRunCommand } from '../../../src/cli/commands/scheduleRun';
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

/** A real SQLite application database selected the same way the monorepo CLI selects it. */
async function sqliteWorkspace(overrides: Record<string, string | undefined> = {}) {
	const directory = await mkdtemp(join(tmpdir(), 'strata-monorepo-queue-cli-'));

	const filename = join(directory, 'app.sqlite');

	await mkdir(join(directory, 'src/jobs'), { recursive: true });

	const changes: Record<string, string | undefined> = {
		APP_ENV: 'local',
		NODE_ENV: 'test',
		TENANCY_DRIVER: 'none',
		DATABASE_URL: `sqlite://${filename}`,
		APP_DATABASE_URL: `sqlite://${filename}`,
		DB_CONNECTION: 'sqlite',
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

	const database = new Database(filename, { create: true });

	restores.push(() => database.close());

	return {
		exec(sql: string) {
			database.query(sql).run();
		},
		all(sql: string) {
			return database.query(sql).all();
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
	test('list, flush and retry boot the selected SQLite application and stop it', async () => {
		const db = await sqliteWorkspace();

		db.exec(
			'CREATE TABLE failed_job(id INTEGER PRIMARY KEY,job_name TEXT NOT NULL,job_id TEXT,handoff TEXT,payload TEXT NOT NULL,exception TEXT NOT NULL,failed_at DATETIME NOT NULL)',
		);

		expect((await captured(() => queueFailedCommand())).logs).toEqual(['No failed jobs.']);

		db.exec(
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
		expect(db.all('SELECT id FROM failed_job')).toEqual([]);
	});
});

describe('monorepo queue:work command', () => {
	test('fails closed without REDIS_URL before booting a worker', async () => {
		await sqliteWorkspace({ REDIS_URL: undefined });

		await expect(queueWorkCommand()).rejects.toThrow('queue:work requires REDIS_URL to be set.');
	});
});

describe('monorepo schedule:run command', () => {
	async function auditWorkspace(tenancy: 'none' | 'rls') {
		const db = await sqliteWorkspace({
			TENANCY_DRIVER: tenancy,
			FEATURE_SIEM_EXPORT: 'true',
			SIEM_EXPORT_URL: 'http://hooks.example.com/siem-schedule-run',
		});

		db.exec(
			'CREATE TABLE audit_log (id INTEGER PRIMARY KEY, user_id INTEGER, action TEXT, subject_type TEXT, subject_id INTEGER, payload TEXT, tenant_id INTEGER, created_at TEXT, exported_at TEXT, ip_address TEXT, user_agent TEXT, checksum TEXT, trace_id TEXT)',
		);
		db.exec(
			"INSERT INTO audit_log (user_id,action,subject_type,subject_id,payload,tenant_id,created_at) VALUES (1,'task.created','task',7,'{}',1,CURRENT_TIMESTAMP)",
		);
		setDnsLookupForTests(async () => [{ address: '1.1.1.1', family: 4 }]);
		const delivered = mock(() => Promise.resolve(new Response('accepted', { status: 200 })));

		globalThis.fetch = delivered as unknown as typeof fetch;

		return { db, delivered };
	}

	test('runs due tasks inside the booted application and exports pending audit logs', async () => {
		const { db, delivered } = await auditWorkspace('none');

		const output = await captured(() => scheduleRunCommand());

		expect(output.logs).toContain('Running scheduled task: heartbeat');
		expect(output.logs).toContain('Running scheduled task: audit-export');
		expect(output.errors).toEqual([]);
		expect(delivered).toHaveBeenCalledTimes(1);
		expect(db.all('SELECT id FROM audit_log WHERE exported_at IS NULL')).toEqual([]);
	});

	test('RLS tenancy reads audit logs through the PostgreSQL bypass policy', async () => {
		const { db, delivered } = await auditWorkspace('rls');

		const output = await captured(() => scheduleRunCommand());

		expect(output.logs).toContain('Running scheduled task: audit-export');
		expect(output.errors).toHaveLength(1);
		expect(output.errors[0]).toContain('Audit export failed.');
		expect(output.errors[0]).toContain('RLS tenant scope requires PostgreSQL.');
		expect(delivered).not.toHaveBeenCalled();
		expect(db.all('SELECT id FROM audit_log WHERE exported_at IS NULL')).toEqual([{ id: 1 }]);
	});
});
