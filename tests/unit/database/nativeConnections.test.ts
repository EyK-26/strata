import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSqliteConnection } from '@getstrata/core/database/sqliteConnection';

describe('SQLite connection', () => {
	test('rejects checkout after close without starting the transaction callback', async () => {
		const sqlite = createSqliteConnection(':memory:');

		await sqlite.close();
		let called = false;

		await expect(
			sqlite.begin(async () => {
				called = true;
			}),
		).rejects.toThrow('SQLite connection is closed.');
		expect(called).toBe(false);
	});

	test('rejects an empty filename', () => {
		expect(() => createSqliteConnection('')).toThrow('SQLite path is not configured');
	});

	test('runs writes, RETURNING inserts, and selects', async () => {
		const sqlite = createSqliteConnection(':memory:');

		await sqlite.unsafe('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
		const inserted = await sqlite.unsafe<{ id: number; name: string }>(
			'INSERT INTO items (name) VALUES (?) RETURNING id, name',
			['alpha'],
		);

		expect(inserted).toEqual([{ id: 1, name: 'alpha' }]);
		const listed = await sqlite.unsafe<{ id: number; name: string }>('SELECT id, name FROM items');

		expect(listed).toEqual([{ id: 1, name: 'alpha' }]);
		expect(await sqlite.unsafe('PRAGMA foreign_keys')).toEqual([{ foreign_keys: 1 }]);
		expect((await sqlite.unsafe('EXPLAIN SELECT id FROM items')).length).toBeGreaterThan(0);
		await sqlite.unsafe('WITH named AS (SELECT id, name FROM items) SELECT name FROM named');
		sqlite.close();
	});
});

describe('SQLite connection pragmas', () => {
	test('file databases use WAL with a busy timeout; memory databases keep the default journal', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'strata-sqlite-pragma-'));

		const file = createSqliteConnection(join(directory, 'app.sqlite'));

		try {
			const [journal] = await file.unsafe<{ journal_mode: string }>('PRAGMA journal_mode');

			const [busy] = await file.unsafe<{ timeout: number }>('PRAGMA busy_timeout');

			const [sync] = await file.unsafe<{ synchronous: number }>('PRAGMA synchronous');

			const [foreignKeys] = await file.unsafe<{ foreign_keys: number }>('PRAGMA foreign_keys');

			expect(journal?.journal_mode).toBe('wal');
			expect(busy?.timeout).toBe(5000);
			expect(sync?.synchronous).toBe(1);
			expect(foreignKeys?.foreign_keys).toBe(1);
		} finally {
			await file.close();
			await rm(directory, { recursive: true, force: true });
		}

		const memory = createSqliteConnection(':memory:');

		try {
			const [journal] = await memory.unsafe<{ journal_mode: string }>('PRAGMA journal_mode');

			const [busy] = await memory.unsafe<{ timeout: number }>('PRAGMA busy_timeout');

			expect(journal?.journal_mode).toBe('memory');
			expect(busy?.timeout).toBe(5000);
		} finally {
			await memory.close();
		}
	});
});
