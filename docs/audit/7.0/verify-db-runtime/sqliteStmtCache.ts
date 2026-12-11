// bun:sqlite Database.query() caches every distinct SQL text; rawSqlite uses it for all statements.
import { createRawSqlitePool } from '/home/user/strata/src/core/database/rawSqlite';
const pool = createRawSqlitePool({ driver: 'sqlite', filename: ':memory:' });
await pool.execute({ text: 'CREATE TABLE t (id INTEGER PRIMARY KEY)', params: [] });
Bun.gc(true);
const before = process.memoryUsage().rss;
for (let n = 0; n < 50000; n++) {
	await pool.execute({ text: `SELECT id FROM t WHERE id IN (${Array.from({ length: (n % 50) + 1 }, () => '?').join(',')}) AND ${n} = ${n}`, params: Array.from({ length: (n % 50) + 1 }, (_, i) => i) });
}
Bun.gc(true);
console.log(`RSS growth after 50k distinct statements: ${Math.round((process.memoryUsage().rss - before) / 1048576)} MiB`);
