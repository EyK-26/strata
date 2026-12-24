import { expect, test } from 'bun:test';

import { defineModel, field } from '@getstrata/core/database/model';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withBoundDatabase } from '../helpers/boundTableHarness';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

class Note extends defineModel({
	table: 'notes',
	fields: { id: field.number(), title: field.string() },
}) {}

test('explain returns the plan, and analyze runs a read and keeps none of its writes', () =>
	withIsolatedPostgres(async (database) => {
		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await sql.unsafe(`CREATE TABLE notes (id serial PRIMARY KEY, title text NOT NULL);
INSERT INTO notes (title) VALUES ('one');
CREATE FUNCTION touch_notes() RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN INSERT INTO notes (title) VALUES ('written'); RETURN true; END $$`);

			await withBoundDatabase(
				{
					definition: {
						default: 'main',
						connections: { main: { url: database.url } },
						models: [Note],
					},
				},
				async (db) => {
					const query = () => db.model(Note).query().where({ title: 'one' });

					const plan = await query().explain();

					expect(plan).toContain('on notes');
					expect(plan).not.toContain('actual time');
					expect(await query().explain({ analyze: true })).toContain('actual');

					// Analyze runs the query, so what a function in it writes is rolled back.
					const writing = () => db.model(Note).query().whereExists('SELECT 1 WHERE touch_notes()');

					expect(await writing().explain()).toContain('touch_notes');
					expect(await writing().explain({ analyze: true })).toContain('actual');
					await expect(
						db.model(Note).query().lockForUpdate().explain({ analyze: true }),
					).rejects.toThrow('accepts only a plain read');
					// The connection is usable and the table as it was.
					expect(await db.model(Note).query().count()).toBe(1);
					// Inside a transaction only the explained query is rolled back.
					await db.transaction(async (transaction) => {
						await transaction.model(Note).create({}, { title: 'after' });
						expect(await transaction.model(Note).query().explain({ analyze: true })).toContain(
							'actual',
						);
					});
					expect(await db.model(Note).query().count()).toBe(2);
				},
			);
		} finally {
			await sql.close();
		}
	}));
