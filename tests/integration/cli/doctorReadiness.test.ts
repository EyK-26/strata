import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SQL } from 'bun';

import { doctor } from '#cli/commands/diagnostics';

import { composeApplication } from '../../../src/bootstrap/application/compose';
import { defineAuth } from '../../../src/bootstrap/auth/accounts';
import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { ACCOUNT_PAGES_ROOT } from '../../helpers/accountPagesRoot';
import { commandInput } from '../../helpers/commandLine';
import { type DefinedApplication, defineTestApplication } from '../../helpers/definedApplication';
import { User } from '../../helpers/definedUser';
import { writeFakeApplication } from '../../helpers/fakeApplication';
import { withMigrationPostgres } from '../../helpers/migrationPostgres';
import { captureConsole } from '../../unit/cli/helpers';

let defined: DefinedApplication;

let entry: string;

let healthy = true;

beforeAll(async () => {
	defined = await defineTestApplication(
		{
			health: async () => healthy,
		},
		'doctor_readiness',
	);
	await sql('CREATE TABLE framework_migrations (name text, application_order bigint)');
	Reflect.set(globalThis, 'doctorApplication', defined.app);
	await writeFile(
		join(defined.root, 'app.ts'),
		`const app = Reflect.get(globalThis, "doctorApplication");
export const boot = (options) => app.boot(options);
export const inspectRoutes = (environment) => app.inspectRoutes(environment);
export const migrations = app.migrations;
`,
	);
	entry = await writeFakeApplication(defined.root, 'app.ts');
});

afterAll(async () => {
	Reflect.deleteProperty(globalThis, 'doctorApplication');
	await defined.cleanup();
});

async function sql(...statements: string[]) {
	const admin = new SQL({ ...postgresUrlOptions(defined.database.url), max: 1 });

	try {
		for (const statement of statements) {
			await admin.unsafe(statement);
		}
	} finally {
		await admin.close();
	}
}

/** What a freshly started server and `doctor` say about the same application. */
async function observe(overrides: Record<string, string> = {}) {
	const env = { ...defined.environment, ...overrides };

	const served = await defined.app.boot({
		mode: 'http',
		environment: env,
		server: { port: 0, hostname: '127.0.0.1' },
	});

	let ready: number;

	try {
		ready = (await fetch(new URL('/ready', served.server?.url))).status;
	} finally {
		await served.application.stop({ reason: 'TEST_DONE' });
	}

	const console = captureConsole();

	const previous = process.exitCode;

	try {
		process.exitCode = 0;
		await doctor(
			{ root: defined.root, application: entry },
			commandInput('doctor', ['--json'], env),
		);
		const report: {
			ready: boolean;
			checks: { name: string; status: string; readiness: boolean; reason?: string }[];
		} = JSON.parse(console.logs.at(-1) ?? '');

		return {
			ready,
			doctor: report.ready,
			code: process.exitCode,
			failed: report.checks.filter(({ status }) => status === 'failed').map(({ name }) => name),
			covered: report.checks.filter(({ readiness }) => readiness).map(({ name }) => name),
			warnings: report.checks.filter(({ status }) => status === 'warning').map(({ name }) => name),
		};
	} finally {
		console.restore();
		process.exitCode = previous ?? 0;
	}
}

const READY = { ready: 200, doctor: true, code: 0, failed: [] };

const notReady = (check: string) => ({ ready: 503, doctor: false, code: 1, failed: [check] });

test('doctor and /ready agree on every readiness condition', async () => {
	expect(await observe()).toMatchObject({ ...READY, covered: ['database', 'schema'] });

	healthy = false;
	expect(await observe()).toMatchObject(notReady('schema'));
	healthy = true;

	expect(await observe({ REDIS_URL: 'redis://127.0.0.1:1' })).toMatchObject(notReady('redis'));

	const migrations = join(defined.root, 'src/db/migrations');

	await mkdir(migrations, { recursive: true });
	await writeFile(
		join(migrations, '0001_pending.ts'),
		'export default { name: "0001_pending", async up() {}, async down() {} };',
	);
	expect(await observe()).toMatchObject({
		...notReady('schema'),
		warnings: expect.arrayContaining(['migrations']),
	});
	await rm(migrations, { recursive: true });

	// A schema written for another configuration is named, not reported as a bare error class.
	await mkdir(migrations, { recursive: true });
	await writeFile(
		join(migrations, '0001_workspaces.ts'),
		'export default { name: "0001_workspaces", accountSchema: { rls: true }, async up() {}, async down() {} };',
	);
	const refused = captureConsole();

	const exitCode = process.exitCode;

	try {
		await doctor(
			{ root: defined.root, application: entry },
			commandInput('doctor', ['--json'], defined.environment),
		);

		expect(refused.logs.at(-1)).toContain('migration 0001_workspaces writes the account schema');
		expect(refused.logs.at(-1)).not.toContain('(TypeError)');
	} finally {
		refused.restore();
		process.exitCode = exitCode ?? 0;
	}

	await rm(migrations, { recursive: true });

	// A record whose file is gone is not a readiness condition: an older release may still serve.
	await sql("INSERT INTO framework_migrations VALUES ('0009_newer', 1)");
	const newer = await observe();

	expect(newer).toMatchObject(READY);
});

test('missing provider settings stop HTTP boots only, and doctor fails for them', async () => {
	const app = composeApplication(
		{
			...defined.definition,
			frontend: 'react',
			auth: defineAuth({ model: User, github: true, scim: true, mfa: false }),
		},
		{ root: ACCOUNT_PAGES_ROOT },
	);

	const message = [
		'Capabilities selected in the auth configuration are missing settings:',
		'  - github: set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET',
		'  - scim: set SCIM_WORKSPACE_TOKENS or SCIM_BEARER_TOKEN',
	].join('\n');

	const environment = defined.environment;

	await expect(app.boot({ mode: 'http', environment })).rejects.toThrow(new Error(message));
	await expect(app.boot({ environment, mode: 'http' })).rejects.toThrow(new Error(message));
	expect(() => app.checkEnvironment(environment)).toThrow(new Error(message));

	// Migrations, route listings, model tools, operator commands and workers need no provider.
	await withMigrationPostgres(async ({ url, runtimeUrl }) => {
		expect(
			await app.migrations.migrate({
				...environment,
				DATABASE_URL: runtimeUrl,
				MIGRATION_DATABASE_URL: url,
			}),
		).toBe(0);
	}, 'doctor_migrates');
	await app.inspectRoutes(environment);
	await app.migrations.readModels(environment, async () => {});

	const queued = { ...environment, QUEUE_DRIVER: 'redis', REDIS_URL: process.env.REDIS_URL };

	for (const mode of ['command', 'worker', 'outbox-worker'] as const) {
		const booted = await app.boot({ environment: queued, mode });

		expect((await booted.application.stop()).successful).toBe(true);
	}

	// A second entry: the first one already holds the application it was imported with.
	const unconfigured = join(defined.root, 'unconfigured');

	await mkdir(unconfigured);

	Reflect.set(globalThis, 'doctorApplication', app);
	await writeFile(
		join(unconfigured, 'app.ts'),
		`const app = Reflect.get(globalThis, "doctorApplication");
export const boot = (options) => app.boot(options);
export const inspectRoutes = (environment) => app.inspectRoutes(environment);
export const migrations = app.migrations;
`,
	);
	const unconfiguredEntry = await writeFakeApplication(unconfigured, 'app.ts');

	const console = captureConsole();

	const previous = process.exitCode;

	try {
		process.exitCode = 0;
		await doctor(
			{ root: unconfigured, application: unconfiguredEntry },
			commandInput('doctor', ['--json'], environment),
		);
		const report: { ready: boolean; checks: { name: string; status: string; reason?: string }[] } =
			JSON.parse(console.logs.at(-1) ?? '');

		expect(report.ready).toBe(false);
		expect(report.checks.find(({ name }) => name === 'capabilities')).toMatchObject({
			status: 'failed',
			reason:
				'Capabilities selected in the auth configuration are missing settings: github: set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET; scim: set SCIM_WORKSPACE_TOKENS or SCIM_BEARER_TOKEN',
		});
	} finally {
		console.restore();
		process.exitCode = previous ?? 0;
	}
});
