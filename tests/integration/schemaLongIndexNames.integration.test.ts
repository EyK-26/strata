import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { Schema } from '#core/database/schema/schema';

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
	await Schema.run(db, (schema) => {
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
					await Schema.run(db, (schema) => {
						schema.table(table, (columns) => {
							if (kind === 'index') {
								columns.index('x');
							} else {
								columns.unique('x');
							}
						});
					});
					expect(await indexes(db, table)).toEqual([defaultIndexName(table, ['x'], kind)]);
					await Schema.run(db, (schema) => {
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
			await Schema.run(db, (schema) => {
				schema.table('invoices', (columns) => columns.index(['x', 'y'], { name }));
			});
			expect(await indexes(db, 'invoices')).toEqual([indexIdentifier(name)]);
			await Schema.run(db, (schema) => {
				schema.table('invoices', (columns) => columns.dropIndex(name));
			});
			expect(await indexes(db, 'invoices')).toEqual([]);
		} finally {
			await db.close();
		}
	}, 'long_index_explicit'));

test('dropIndex of a long name leaves an index stored under the truncated name alone', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const drop = (table: string, name: string) =>
			Schema.run(db, (schema) => {
				schema.table(table, (columns) => columns.dropIndex(name));
			});

		try {
			// PostgreSQL truncates a name created outside the schema builder. The builder only
			// drops the hashed identifier it creates, whatever columns or expression the
			// truncated index has.
			const shared = 'b'.repeat(58);

			await createTable(db, shared);

			for (const [name, definition] of [
				[`idx_${shared}_x_index`, '(x)'],
				[`custom_${'c'.repeat(70)}`, '(x)'],
				[`idx_${shared}_x_fullText`, "(to_tsvector('simple', x))"],
			] as const) {
				await db.unsafe(`CREATE INDEX "${name}" ON "${shared}"${definition}`);
				const stored = await indexes(db, shared);

				expect(stored).toEqual([name.slice(0, 63)]);
				await expect(drop(shared, name)).rejects.toMatchObject({ errno: '42704' });
				expect(await indexes(db, shared)).toEqual(stored);
				await db.unsafe(`DROP INDEX "${stored[0]}"`);
			}
		} finally {
			await db.close();
		}
	}, 'long_index_truncated'));
