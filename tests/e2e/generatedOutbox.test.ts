import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { captureStream, processGroupMembers } from '../helpers/childSupervisor';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../helpers/generatedSecurityApp';
import { installQualificationNotes } from '../helpers/qualificationNotes';

/** Writes one note, then waits for this test. The worker process says when a SIGTERM reached it. */
const LISTENER = `import { defineDurableListener } from '@getstrata/framework/listeners';
import { Note } from '../models/Note.ts';

process.on('SIGTERM', () => console.log('SIGTERM received'));

export default defineDurableListener({
	name: 'fixture.effect',
	event: 'fixture.published',
	async handle(event, { database, signal }) {
		await database.model(Note).create({ body: 'effect:' + event.id, tenant_id: Number(event.tenantId) });
		await fetch(process.env.LISTENER_BARRIER + event.id, { method: 'POST', body: String(process.pid) });
		signal.throwIfAborted();
	},
});
`;

const PUBLISH = `import { bootApplication } from '@getstrata/framework/application';
import definition from './app.ts';
import { Note } from './models/Note.ts';

const id = process.argv[2];
const app = await bootApplication(definition, { migrate: false, mode: 'command' });

try {
	await app.invoke(
		{ kind: 'command', actor: { kind: 'system', policy: 'fixture' }, tenant: { id: 1 } },
		({ database, policy }) =>
			policy.run(database, { kind: 'tenant', tenantId: 1 }, async (selected) => {
				await selected.model(Note).create({ body: 'producer:' + id, tenant_id: 1 });
				await app.outbox.publish(selected, 'fixture.published', {}, { id, tenantId: 1 });
			}),
	);
	console.log(JSON.stringify({ outbox: Object.keys(app.outbox), frozen: Object.isFrozen(app.outbox) }));
} finally {
	await app.application.stop();
}
`;

const PUBLISHER_CONTRACT = `import type { BootstrappedApp } from '@getstrata/framework/application';
import type { Database, TransactionSession } from '@getstrata/framework/database';

export function publisherContract(app: BootstrappedApp, tx: TransactionSession, db: Database): void {
	void app.outbox.publish(tx, 'fixture.published', {}, { tenantId: 1 });
	// @ts-expect-error Publishing requires a transaction.
	void app.outbox.publish(db, 'fixture.published', {}, { tenantId: 1 });
	// @ts-expect-error Only a worker takes deliveries.
	void app.outbox.work({ signal: new AbortController().signal });
	// @ts-expect-error Only an operator's command retries a delivery.
	void app.outbox.retry('event', 'listener');
	// @ts-expect-error The outbox names no service of the application.
	void app.outbox.token;
	// @ts-expect-error The publisher cannot be replaced.
	app.outbox = app.outbox;
}
`;

interface Delivery {
	readonly status: string;
	readonly attempts: number;
	readonly completed_at: string | null;
	/** Milliseconds the lease still has. */
	readonly lease: number | null;
}

type WorkerProcess = ReturnType<typeof startWorker>;

let fixture: Awaited<ReturnType<typeof createGeneratedSecurityApp>>;

let sql: SQL;

let env: Record<string, string | undefined>;

/** Every start of the listener, with its process and what lets it go on. */
const started: { id: string; pid: number; release: () => void }[] = [];

const barrier = Bun.serve({
	hostname: '127.0.0.1',
	port: 0,
	idleTimeout: 0,
	async fetch(request) {
		const pid = Number(await request.text());

		const { promise, resolve } = Promise.withResolvers<void>();

		started.push({ id: new URL(request.url).pathname.slice(1), pid, release: resolve });
		await promise;

		return new Response();
	},
});

const workers = new Set<WorkerProcess>();

/** The command relays a SIGTERM to the worker it runs as its child; both are in one group. */
function startWorker() {
	const child = Bun.spawn(
		[process.execPath, join(fixture.app, 'node_modules/.bin/strata'), 'outbox:work'],
		{
			cwd: fixture.app,
			env,
			detached: true,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'inherit',
		},
	);

	const worker = { child, output: '' };

	void captureStream(child.stdout, (value) => {
		worker.output += value;
	});
	workers.add(worker);

	return worker;
}

/** Polls until `read` finds something. Fails when the worker ends first. */
async function awaited<T>(
	worker: WorkerProcess,
	read: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
	for (;;) {
		const value = await read();

		if (value) {
			return value;
		}

		if (worker.child.exitCode !== null) {
			throw new Error(`The worker ended with ${worker.child.exitCode}:\n${worker.output}`);
		}

		await Bun.sleep(50);
	}
}

/** The start of the listener for this event in the process of this worker. */
const listening = (worker: WorkerProcess, id: string) =>
	awaited(worker, async () => {
		const processes = await processGroupMembers(worker.child.pid);

		return started.find((start) => start.id === id && processes.includes(start.pid));
	});

async function delivery(id: string): Promise<Delivery | undefined> {
	const [row] = await sql<Delivery[]>`
		SELECT status, attempts, completed_at,
			(lease_until - EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::integer AS lease
		FROM strata_outbox_delivery WHERE event_id = ${id} AND listener_name = 'fixture.effect'`;

	return row;
}

const completed = (worker: WorkerProcess, id: string) =>
	awaited(worker, async () => {
		const row = await delivery(id);

		return row?.status === 'completed' ? row : undefined;
	});

/** The notes of an event in workspace 1: `producer` from its publisher, `effect` from the listener. */
const notes = async (id: string) =>
	(
		await sql`SELECT split_part(body, ':', 1) AS kind FROM notes
			WHERE tenant_id = 1 AND body LIKE ${`%:${id}`} ORDER BY body DESC`
	).map(({ kind }: { kind: string }) => kind);

async function command(args: string[], extra: Record<string, string> = {}): Promise<string> {
	const child = Bun.spawn([process.execPath, ...args], {
		cwd: fixture.app,
		env: { ...env, ...extra },
		stdout: 'pipe',
		stderr: 'inherit',
	});

	const output = await new Response(child.stdout).text();

	expect({ args, code: await child.exited, output }).toMatchObject({ code: 0 });

	return output;
}

async function publish() {
	const id = crypto.randomUUID();

	return { id, output: await command(['src/publish.ts', id]) };
}

/** The command ends cleanly, and leaves no process behind. */
async function ended({ child }: WorkerProcess): Promise<void> {
	expect(await child.exited).toBe(0);
	expect(await processGroupMembers(child.pid)).toEqual([]);
}

async function stop(worker: WorkerProcess): Promise<void> {
	worker.child.kill('SIGTERM');
	await ended(worker);
}

/** Ends the command and its worker without a chance to finish anything. */
async function kill({ child }: WorkerProcess): Promise<void> {
	for (const pid of await processGroupMembers(child.pid)) {
		process.kill(pid, 'SIGKILL');
	}

	await child.exited;

	while ((await processGroupMembers(child.pid)).length) {
		await Bun.sleep(10);
	}
}

beforeAll(async () => {
	fixture = await createGeneratedSecurityApp('rls', [
		'--frontend=api',
		'--cache=array',
		'--queue=sync',
		'--mail=log',
	]);
	sql = new SQL({ ...postgresUrlOptions(fixture.migrationUrl), max: 1 });
	env = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		APP_ENV: 'local',
		APP_URL: 'http://127.0.0.1:3000',
		DATABASE_URL: fixture.runtimeUrl,
		APP_DATABASE_URL: fixture.runtimeUrl,
		OPERATIONS_DATABASE_URL: fixture.operationsUrl,
		MIGRATION_DATABASE_URL: '',
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
		OTEL_SDK_DISABLED: 'true',
		LISTENER_BARRIER: barrier.url.href,
	};
	const source = join(fixture.app, 'src');

	await copyFile(join(fixture.app, '.env.example'), join(fixture.app, '.env'));
	await installQualificationNotes(fixture.app, 'rls');
	await mkdir(join(source, 'listeners'), { recursive: true });
	await writeFile(join(source, 'listeners/installedOutbox.ts'), LISTENER);
	await writeFile(join(source, 'publish.ts'), PUBLISH);
	await command(['run', 'db:migrate', '--seed'], { MIGRATION_DATABASE_URL: fixture.migrationUrl });
});

afterEach(async () => {
	for (const { release } of started) {
		release();
	}

	for (const worker of workers) {
		await kill(worker);
	}

	workers.clear();
	// A worker of the next test takes the oldest event first.
	await sql`TRUNCATE strata_outbox_event CASCADE`;
});

afterAll(async () => {
	await barrier.stop(true);
	await sql?.close();
	await fixture?.close();
});

test('an application can publish in a transaction, and nothing else with its outbox', async () => {
	await writeFile(join(fixture.app, 'src/publisher.contract.ts'), PUBLISHER_CONTRACT);
	await command(['run', 'check']);
	expect(JSON.parse((await publish()).output)).toEqual({ outbox: ['publish'], frozen: true });
});

test('a worker delivers an event once, and a later worker leaves it alone', async () => {
	const { id } = await publish();

	expect(await delivery(id)).toMatchObject({ status: 'pending', attempts: 0 });
	expect(await notes(id)).toEqual(['producer']);

	const first = startWorker();

	(await listening(first, id)).release();
	const delivered = await completed(first, id);

	expect(delivered.attempts).toBe(1);
	expect(await notes(id)).toEqual(['producer', 'effect']);
	await stop(first);

	const { id: next } = await publish();

	const second = startWorker();

	(await listening(second, next)).release();
	await completed(second, next);
	await stop(second);
	expect(await delivery(id)).toEqual(delivered);
	expect(await notes(id)).toEqual(['producer', 'effect']);
	expect(started.filter((start) => start.id === id)).toHaveLength(1);
});

test('SIGTERM lets a worker finish the delivery it has', async () => {
	const { id } = await publish();

	const worker = startWorker();

	const { release } = await listening(worker, id);

	worker.child.kill('SIGTERM');
	await awaited(worker, () => worker.output.match('SIGTERM received') ?? undefined);
	expect(await delivery(id)).toMatchObject({ status: 'processing', attempts: 1 });
	expect(worker.child.exitCode).toBeNull();
	// The listener fails when the stop has aborted its signal.
	release();
	await ended(worker);
	expect(await delivery(id)).toMatchObject({ status: 'completed', attempts: 1 });
	expect(await notes(id)).toEqual(['producer', 'effect']);
});

test('another worker delivers what a killed one had, once the lease of a minute has ended', async () => {
	const { id } = await publish();

	const killed = startWorker();

	await listening(killed, id);
	await kill(killed);

	const abandoned = await delivery(id);

	expect(abandoned).toMatchObject({ status: 'processing', attempts: 1 });
	expect(abandoned?.lease).toBeGreaterThan(30_000);
	expect(abandoned?.lease).toBeLessThanOrEqual(60_000);
	expect(await notes(id)).toEqual(['producer']);
	await sql`UPDATE strata_outbox_delivery SET lease_until = 0 WHERE event_id = ${id}`;

	const recovering = startWorker();

	(await listening(recovering, id)).release();
	expect((await completed(recovering, id)).attempts).toBe(2);
	expect(await notes(id)).toEqual(['producer', 'effect']);
	await stop(recovering);
});
