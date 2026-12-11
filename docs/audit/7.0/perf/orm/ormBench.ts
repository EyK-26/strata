// ORM vs raw Bun SQL on the audit_perf Postgres database.
// Usage: bun ormBench.ts <task> ; tasks: insert10k, select10k, select100k, eager1000, json10k
import { SQL } from 'bun';
import { defineModel, field } from '@getstrata/core/database/model';
import { benchDefinition, defineApp } from '../runtime/appFixture';

const URL = 'postgresql://postgres:pw@localhost:5432/audit_perf';

class Child extends defineModel({
	table: 'children',
	fields: {
		id: field.number(),
		parent_id: field.number(),
		body: field.string(),
		score: field.number(),
		meta: field.nullable(field.json<{ tag: string; n: number }>()),
		created_at: field.timestamp(),
	},
}) {
	static $fillable = ['parent_id', 'body', 'score', 'meta'] as const;
	static $timestamps = false;
}
class Parent extends defineModel({
	table: 'parents',
	fields: { id: field.number(), name: field.string(), created_at: field.timestamp() },
}) {
	static $fillable = ['name'] as const;
	static $timestamps = false;
	children() {
		return this.hasMany(() => Child, 'parent_id');
	}
}

const app = defineApp(benchDefinition({ database: () => ({ driver: 'pgsql', url: URL, max: 4 }), models: [Parent, Child] }));
const boot = await (app as any).bootstrapApp({ migrate: false });
const raw = new SQL(URL, { max: 4 });
const cmd = { kind: 'command', actor: { kind: 'system', policy: 'bench' } } as const;
const run = <T>(work: (db: any) => Promise<T>) => boot.invoke(cmd, ({ database }: any) => work(database)) as Promise<T>;

const reps = 3;
async function timeIt(label: string, fn: () => Promise<unknown>, before?: () => Promise<void>) {
	const xs: number[] = [];
	for (let i = 0; i < reps; i++) {
		if (before) await before();
		Bun.gc(true);
		const h0 = process.memoryUsage().heapUsed;
		const t0 = performance.now();
		await fn();
		xs.push(performance.now() - t0);
		if (i === reps - 1) console.log(`   (heap delta last rep ${((process.memoryUsage().heapUsed - h0) / 1048576).toFixed(1)} MB)`);
	}
	xs.sort((a, b) => a - b);
	console.log(`${label.padEnd(52)} median=${xs[1]!.toFixed(1)}ms [${xs[0]!.toFixed(1)}..${xs[2]!.toFixed(1)}]`);
	return xs[1]!;
}

async function reset(children: number, parents = 1000) {
	await raw`TRUNCATE children, parents RESTART IDENTITY`;
	const ps = Array.from({ length: parents }, (_, i) => ({ name: `p${i}` }));
	for (let i = 0; i < ps.length; i += 5000) await raw`INSERT INTO parents ${raw(ps.slice(i, i + 5000), 'name')}`;
	const rows = Array.from({ length: children }, (_, i) => ({ parent_id: (i % parents) + 1, body: `body ${i} lorem ipsum dolor sit amet`, score: i % 997, meta: { tag: `t${i % 13}`, n: i } }));
	for (let i = 0; i < rows.length; i += 5000) await raw`INSERT INTO children ${raw(rows.slice(i, i + 5000), 'parent_id', 'body', 'score', 'meta')}`;
	await raw`ANALYZE children`;
}

const task = process.argv[2];
const n = Number(process.argv[3] ?? 10000);
const rowsOf = (count: number) => Array.from({ length: count }, (_, i) => ({ parent_id: (i % 1000) + 1, body: `body ${i} lorem ipsum dolor sit amet`, score: i % 997, meta: { tag: `t${i % 13}`, n: i } }));

if (task === 'insert') {
	const rows = rowsOf(n);
	await timeIt(`raw Bun SQL: ${n} single-row INSERTs (sequential)`, async () => { for (const r of rows) await raw`INSERT INTO children ${raw(r)}`; }, () => reset(0));
	await timeIt(`raw Bun SQL: ${n} rows, multi-row INSERT 5k/stmt`, async () => { for (let i = 0; i < rows.length; i += 5000) await raw`INSERT INTO children ${raw(rows.slice(i, i + 5000))}`; }, () => reset(0));
	await timeIt(`ORM: ${n} x model(Child).create() in one command`, () => run(async (db) => { const m = db.model(Child); for (const r of rows) await m.create(r); }), () => reset(0));
	await timeIt(`ORM: ${n} x create() inside one transaction`, () => run((db) => db.transaction(async (tx: any) => { const m = tx.model(Child); for (const r of rows) await m.create(r); })), () => reset(0));
	await timeIt(`ORM: parent.children().createMany(${n})`, () => run(async (db) => { const p = await db.model(Parent).findOrFail(1); await p.children().createMany(rows.map(({ parent_id, ...r }) => r)); }), () => reset(0));
} else if (task === 'select') {
	await reset(n);
	await timeIt(`raw Bun SQL: SELECT * ${n} rows`, async () => { const r = await raw`SELECT * FROM children ORDER BY id`; if (r.length !== n) throw new Error('count'); });
	await timeIt(`ORM: model(Child).query().orderBy(id).get() ${n}`, () => run(async (db) => { const r = await db.model(Child).query().orderBy({ id: 'asc' }).get(); if (r.length !== n) throw new Error('count'); }));
	await timeIt(`ORM: query().select(all cols).get() ${n} (projection)`, () => run(async (db) => { const r = await db.model(Child).query().orderBy({ id: 'asc' }).select('id', 'parent_id', 'body', 'score', 'meta', 'created_at').get(); if (r.length !== n) throw new Error('count'); }));
	await timeIt(`ORM: repository().findAll() ${n}`, () => run(async (db) => { const r = await db.model(Child).repository().findAll(); if (r.length !== n) throw new Error('count'); }));
	await timeIt(`ORM: chunkById(1000) over ${n}`, () => run(async (db) => { let c = 0; await db.model(Child).repository().chunkById(1000, async (rows: unknown[]) => { c += rows.length; }); if (c !== n) throw new Error(`count ${c}`); }));
	if (n <= 10000) {
		await timeIt(`raw: JSON.stringify ${n} rows`, async () => { const r = await raw`SELECT * FROM children ORDER BY id`; JSON.stringify(r); });
		await timeIt(`ORM: JSON.stringify(models) ${n}`, () => run(async (db) => { const r = await db.model(Child).query().orderBy({ id: 'asc' }).get(); JSON.stringify(r); }));
		const models = await run((db) => db.model(Child).query().orderBy({ id: 'asc' }).get()) as any[];
		const rows = await raw`SELECT * FROM children ORDER BY id`;
		await timeIt(`serialize only: JSON.stringify(raw rows) ${n}`, async () => { JSON.stringify(rows); });
		await timeIt(`serialize only: models.map(toJSON)+stringify ${n}`, () => run(async (db) => { const r = await db.model(Child).query().orderBy({ id: 'asc' }).get(); const t0 = performance.now(); JSON.stringify(r); (globalThis as any).__ser = performance.now() - t0; }));
		console.log(`   last in-run serialize-only time: ${(globalThis as any).__ser.toFixed(1)}ms`);
	}
} else if (task === 'eager') {
	await reset(n, 1000);
	await timeIt(`raw: 1000 parents + children IN (...) (2 queries)`, async () => {
		const ps = await raw`SELECT * FROM parents ORDER BY id`;
		const ids = ps.map((p: any) => p.id);
		const cs = await raw`SELECT * FROM children WHERE parent_id IN ${raw(ids)}`;
		const by = new Map<number, any[]>();
		for (const c of cs) (by.get(c.parent_id) ?? by.set(c.parent_id, []).get(c.parent_id)!).push(c);
		for (const p of ps) p.children = by.get(p.id) ?? [];
	});
	await timeIt(`ORM: Parent.query().with('children').get() (1000 parents, ${n} children)`, () => run(async (db) => { const r = await db.model(Parent).query().orderBy({ id: 'asc' }).with('children').get(); if (r.length !== 1000) throw new Error('count'); }));
	await timeIt(`ORM N+1: for each parent await p.children().get()`, () => run(async (db) => { const r = await db.model(Parent).query().orderBy({ id: 'asc' }).get(); for (const p of r) await p.children().get(); }));
	await timeIt(`ORM: with('children') then JSON.stringify`, () => run(async (db) => { const r = await db.model(Parent).query().orderBy({ id: 'asc' }).with('children').get(); JSON.stringify(r); }));
}
await boot.application.stop({ reason: 'done' });
await raw.close();
process.exit(0);
