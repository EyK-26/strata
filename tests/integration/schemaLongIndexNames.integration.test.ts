import { expect, test } from 'bun:test';

import { Schema } from '@getstrata/core/database/schema';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import {
	defaultIndexName,
	indexIdentifier,
} from '../../src/core/database/schema/grammars/compileStatements';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

async function indexes(db: SQL, table: string): Promise<string[]> {
	const rows = await db.unsafe<{ indexname: string }[]>(
		'SELECT indexname FROM pg_indexes WHERE tablename = $1 ORDER BY indexname',
		[table],
	);

	return rows.map((row) => row.indexname);
}

async function createTable(db: SQL, table: string) {
	await Schema.run(db, 'pgsql', (schema) => {
		schema.create(table, (columns) => {
			columns.string('x');
			columns.string('y');
		});
	});
}

/** Default name lengths below, at and above the limit. Identifiers are ASCII only. */
const tables = [
	['a'.repeat(50), 62],
	['a'.repeat(51), 63],
	['a'.repeat(52), 64],
	['a'.repeat(59), 71],
] as const;

test('PostgreSQL drops default-named indexes by their full name below, at and above 63 bytes', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			for (const [table, bytes] of tables) {
				for (const kind of ['index', 'unique'] as const) {
					const name = `idx_${table}_x_${kind}`;

					expect(Buffer.byteLength(name) - (kind === 'unique' ? 1 : 0)).toBe(bytes);
					await createTable(db, table);
					await Schema.run(db, 'pgsql', (schema) => {
						schema.table(table, (columns) => {
							if (kind === 'index') {
								columns.index('x');
							} else {
								columns.unique('x');
							}
						});
					});
					expect(await indexes(db, table)).toEqual([defaultIndexName(table, ['x'], kind)]);
					await Schema.run(db, 'pgsql', (schema) => {
						schema.table(table, (columns) => columns.dropIndex(name));
					});
					expect({ name, remaining: await indexes(db, table) }).toEqual({ name, remaining: [] });
					await db.unsafe(`DROP TABLE "${table}"`);
				}
			}
		} finally {
			await db.close();
		}
	}, 'long_index_drop'));

test('PostgreSQL drops a long explicit index name it created', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const name = `custom_${'e'.repeat(70)}`;

		try {
			await createTable(db, 'invoices');
			await Schema.run(db, 'pgsql', (schema) => {
				schema.table('invoices', (columns) => columns.index(['x', 'y'], { name }));
			});
			expect(await indexes(db, 'invoices')).toEqual([indexIdentifier(name)]);
			await Schema.run(db, 'pgsql', (schema) => {
				schema.table('invoices', (columns) => columns.dropIndex(name));
			});
			expect(await indexes(db, 'invoices')).toEqual([]);
		} finally {
			await db.close();
		}
	}, 'long_index_explicit'));

test('PostgreSQL drops a legacy truncated index only when its columns produce the requested name', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const drop = (table: string, name: string) =>
			Schema.run(db, 'pgsql', (schema) => {
				schema.table(table, (columns) => columns.dropIndex(name));
			});

		try {
			// Indexes created before hashing hold the name PostgreSQL truncated.
			for (const [table] of tables.filter(([, bytes]) => bytes > 63)) {
				for (const [kind, unique] of [
					['index', ''],
					['unique', 'UNIQUE '],
				] as const) {
					const name = `idx_${table}_x_${kind}`;

					await createTable(db, table);
					await db.unsafe(`CREATE ${unique}INDEX "${name}" ON "${table}"(x)`);
					const [legacy] = await indexes(db, table);

					expect(Buffer.byteLength(legacy ?? '')).toBeLessThanOrEqual(63);
					expect(name.startsWith(legacy ?? '-')).toBe(true);
					await drop(table, name);
					expect({ name, remaining: await indexes(db, table) }).toEqual({ name, remaining: [] });
					await db.unsafe(`DROP TABLE "${table}"`);
				}
			}

			// Two default names that share their first 63 bytes: the old code created only the
			// first. Dropping the second must keep the first.
			const shared = 'b'.repeat(58);

			const first = `idx_${shared}_x_index`;

			await createTable(db, shared);
			await db.unsafe(`CREATE INDEX "${first}" ON "${shared}"(x)`);
			const before = await indexes(db, shared);

			expect(before).toHaveLength(1);
			await drop(shared, `idx_${shared}_x_unique`);
			await drop(shared, `idx_${shared}_x_y_index`);
			expect(await indexes(db, shared)).toEqual(before);
			await drop(shared, first);
			expect(await indexes(db, shared)).toEqual([]);

			// An index that a long explicit name or an expression produced cannot be verified.
			for (const [name, definition] of [
				[`custom_${'c'.repeat(70)}`, '(x)'],
				[`idx_${shared}_x_fullText`, "(to_tsvector('simple', x))"],
			] as const) {
				await db.unsafe(`CREATE INDEX "${name}" ON "${shared}"${definition}`);
				const stored = await indexes(db, shared);

				await expect(drop(shared, name)).rejects.toThrow(
					'created before long index names were hashed, and cannot verify it is the same index',
				);
				expect(await indexes(db, shared)).toEqual(stored);
				await db.unsafe(`DROP INDEX "${stored[0]}"`);
			}

			// The truncated name on another table is never touched.
			await createTable(db, 'other');
			await db.unsafe(`CREATE INDEX "${first}" ON "other"(x)`);
			await drop(shared, first);
			expect(await indexes(db, 'other')).toHaveLength(1);
		} finally {
			await db.close();
		}
	}, 'long_index_legacy'));
