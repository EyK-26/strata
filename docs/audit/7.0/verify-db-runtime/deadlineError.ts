// Error shape when a transaction's checkout is aborted by a request deadline, and when the DB is down.
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens';
import { createApplication } from '/home/user/strata/src/core/runtime/application';

function describe(e: any, depth = 0): string {
	const pad = '  '.repeat(depth);
	let s = `${pad}${e?.constructor?.name} code=${e?.code ?? '-'} data=${e?.data ?? '-'} msg=${JSON.stringify(e?.message)}`;
	const kids = e?.errors ?? (e?.cause ? [e.cause] : []);
	if (depth < 4) for (const k of kids) s += '\n' + describe(k, depth + 1);
	return s;
}

for (const [label, url, max] of [
	['exhausted pool + 1s deadline', 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime', 1],
	['database down (closed port)', 'postgresql://postgres:pw@localhost:5499/audit_verify_db_runtime', 2],
] as const) {
	const app = createApplication({
		providers: [],
		services: createDatabaseBindings({ default: 'main', connections: { main: { driver: 'pgsql', url, max, connectionTimeout: 2 } } }),
	});
	try {
		await app.start();
	} catch (e) {
		console.log(`${label}: app.start() rejected:\n${describe(e)}`);
		continue;
	}
	console.log(`${label}: app.start() succeeded`);
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const holder = label.startsWith('exhausted')
		? app.run({ kind: 'command' }, (s) => s.resolve(DATABASE_SESSION_TOKEN).transaction(async (t) => { await t.execute({ text: 'SELECT 1', params: [] }); await gate; }))
		: Promise.resolve();
	await Bun.sleep(200);
	const t0 = performance.now();
	try {
		await app.run({ kind: 'request', deadlineAtMs: Date.now() + 1000 }, (s) =>
			s.resolve(DATABASE_SESSION_TOKEN).transaction(async (t) => t.execute({ text: 'SELECT 1', params: [] })),
		);
		console.log('unexpected success');
	} catch (e) {
		console.log(`${label}: transaction rejected after ${Math.round(performance.now() - t0)}ms:\n${describe(e)}`);
	}
	release();
	await holder.catch(() => {});
	const t1 = performance.now();
	try {
		await app.run({ kind: 'request' }, (s) => s.resolve(DATABASE_SESSION_TOKEN).execute({ text: 'SELECT 1', params: [] }));
	} catch (e) {
		console.log(`${label}: execute rejected after ${Math.round(performance.now() - t1)}ms:\n${describe(e)}`);
	}
	release();
	await holder.catch(() => {});
	await app.stop();
}
