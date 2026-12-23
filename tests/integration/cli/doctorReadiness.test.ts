import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SQL } from 'bun';

import { runDiagnostic } from '../../../packages/strata-cli/src/commands/diagnostics';
import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { type DefinedApplication, defineTestApplication } from '../../helpers/definedApplication';
import { captureConsole } from '../../unit/cli/helpers';

let defined: DefinedApplication;

let entry: string;

let healthy = true;

beforeAll(async () => {
	defined = await defineTestApplication({ health: async () => healthy }, 'doctor_readiness');
	await sql(
		'CREATE TABLE framework_migrations (name text, checksum text, application_order bigint)',
	);
	entry = join(defined.root, 'app.ts');
	Reflect.set(globalThis, 'doctorApplication', defined.app);
	await writeFile(
		entry,
		`const app = Reflect.get(globalThis, "doctorApplication");
export const createApp = (options) => app.createApp(options);
export const inspectRoutes = (environment) => app.inspectRoutes(environment);
export const migrations = app.migrations;
`,
	);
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

	const served = await defined.app.createAppServer({
		environment: env,
		server: { port: 0, native: { hostname: '127.0.0.1' } },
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
		await runDiagnostic('doctor', { root: defined.root, application: entry }, ['--json'], env);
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

	// A record whose file is gone is not a readiness condition: an older release may still serve.
	await sql("INSERT INTO framework_migrations VALUES ('0009_newer', 'x', 1)");
	const newer = await observe();

	expect(newer).toMatchObject(READY);
}, 60_000);
