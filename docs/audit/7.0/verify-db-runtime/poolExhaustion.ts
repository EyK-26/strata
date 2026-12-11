// Pool exhaustion: what does a caller see when every pooled connection is held?
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens';
import { createApplication } from '/home/user/strata/src/core/runtime/application';

const url = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime';

const app = createApplication({
	providers: [],
	services: createDatabaseBindings({
		default: 'main',
		connections: { main: { driver: 'pgsql', url, max: 2, connectionTimeout: 1 } },
	}),
});

await app.start();

let releaseHolders!: () => void;
const gate = new Promise<void>((r) => (releaseHolders = r));

// Two transactions hold both connections (as two slow request handlers would).
const holders = [1, 2].map(() =>
	app.run({ kind: 'command' }, async (scope) => {
		const db = scope.resolve(DATABASE_SESSION_TOKEN);
		await db.transaction(async (tx) => {
			await tx.execute({ text: 'SELECT 1', params: [] });
			await gate;
		});
	}),
);
await Bun.sleep(300);

function timed<T>(label: string, p: Promise<T>, ms: number) {
	const start = performance.now();
	return Promise.race([
		p.then(
			() => `${label}: resolved after ${Math.round(performance.now() - start)}ms`,
			(e) => `${label}: rejected after ${Math.round(performance.now() - start)}ms: ${e?.code ?? ''} ${e?.message}`,
		),
		Bun.sleep(ms).then(() => `${label}: STILL PENDING after ${ms}ms (no acquisition timeout)`),
	]);
}

// 1. Plain execute outside a transaction.
const plain = app.run({ kind: 'command' }, (scope) =>
	scope.resolve(DATABASE_SESSION_TOKEN).execute({ text: 'SELECT 1 AS one', params: [] }),
);
// 2. A transaction without a signal or deadline.
const tx = app.run({ kind: 'command' }, (scope) =>
	scope.resolve(DATABASE_SESSION_TOKEN).transaction(async (t) => t.execute({ text: 'SELECT 1', params: [] })),
);
// 3. A request with a 1s deadline: does the deadline bound a plain execute?
const deadlined = app.run({ kind: 'request', deadlineAtMs: Date.now() + 1000 }, (scope) =>
	scope.resolve(DATABASE_SESSION_TOKEN).execute({ text: 'SELECT 1 AS one', params: [] }),
);
// 4. Same deadline, transaction.
const deadlinedTx = app.run({ kind: 'request', deadlineAtMs: Date.now() + 1000 }, (scope) =>
	scope.resolve(DATABASE_SESSION_TOKEN).transaction(async (t) => t.execute({ text: 'SELECT 1', params: [] })),
);

console.log(
	(
		await Promise.all([
			timed('execute (no signal)', plain, 4000),
			timed('transaction (no signal)', tx, 4000),
			timed('execute (request deadline 1s)', deadlined, 4000),
			timed('transaction (request deadline 1s)', deadlinedTx, 4000),
		])
	).join('\n'),
);

releaseHolders();
await Promise.allSettled([...holders, plain, tx, deadlined, deadlinedTx]);
console.log('after release: plain', await plain.then((r) => JSON.stringify(r), (e) => 'rejected ' + e?.message));
await app.stop();
