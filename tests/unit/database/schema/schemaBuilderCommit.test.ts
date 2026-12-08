import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';

import type { MigrationDatabase } from '@getstrata/core/database/migrations/types';
import {
	createSchemaBuilder,
	resolveDatabaseDriver,
	Schema,
} from '@getstrata/core/database/schema';

test('a bound schema builder commits its queued statements to its own database', async () => {
	const sqlite = new Database(':memory:');

	const db: MigrationDatabase = {
		async unsafe<T>(query: string) {
			return sqlite.query(query).all() as T[];
		},
	};

	try {
		const builder = createSchemaBuilder(db, resolveDatabaseDriver({ connection: ' SQLite ' }));

		builder.create('notes', (table) => {
			table.id();
			table.string('title', 80);
		});
		expect(sqlite.query("SELECT name FROM sqlite_master WHERE name = 'notes'").all()).toEqual([]);

		await builder.commit();

		sqlite.query("INSERT INTO notes (title) VALUES ('first')").run();
		expect(sqlite.query('SELECT id, title FROM notes').all()).toEqual([{ id: 1, title: 'first' }]);
	} finally {
		sqlite.close();
	}
});

test('an untyped caller selecting an unknown driver is refused when compiling', () => {
	const builder = Schema.builder('oracle' as never);

	expect(() =>
		builder.create('notes', (table) => {
			table.id();
		}),
	).toThrow('Unsupported database driver: oracle');
	expect(builder.toSql()).toEqual([]);
});
