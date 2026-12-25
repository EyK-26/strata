import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { describeTables } from '../../../packages/strata-cli/src/databaseInspection';
import { columnSpec } from '../../../packages/strata-cli/src/syncChecklist';
import type { CommandBootstrappedApp } from '../../../src/bootstrap/application';
import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../../helpers/isolatedPostgres';

test('a CHECK that lists the values of one column reads as an enum', async () => {
	await withIsolatedPostgres(async ({ url }) => {
		const sql = new SQL({ ...postgresUrlOptions(url), max: 1 });

		// The one call `describeTables` makes of an application.
		const app = {
			invoke: (_: unknown, work: (services: unknown) => unknown) =>
				work({
					database: {
						execute: ({ text, params }: { text: string; params: [string[]] }) =>
							sql.unsafe(text, [sql.array(params[0], 'TEXT')]),
					},
				}),
		} as unknown as CommandBootstrappedApp;

		try {
			await sql.unsafe(`CREATE TYPE mood AS ENUM ('calm', 'busy');
CREATE DOMAIN code AS varchar(5);
CREATE TABLE things (
  t TEXT NOT NULL CHECK (t IN ('web', 'store')),
  quoted TEXT CHECK (quoted IN ('it''s', 'a, b', 'x''::text', 'back\\slash')),
  "Only" TEXT CHECK ("Only" = 'one'),
  v VARCHAR(10) CHECK (v IN ('it''s', 'a, b', 'x''::text', 'back\\slash')),
  "Sole v" VARCHAR CHECK ("Sole v" = 'one'),
  c CHAR(3) CHECK (c IN ('abc', 'def')),
  long VARCHAR(2) CHECK (long IN ('abc', 'ab')),
  spaced TEXT CHECK (spaced IN (' a', 'b')),
  narrowed TEXT CHECK (narrowed IN ('a', 'b')) CHECK (narrowed <> 'a'),
  cast_num INTEGER CHECK (cast_num::text IN ('1', '2')),
  cast_id UUID CHECK (cast_id::text = 'x'),
  d code CHECK (d IN ('a', 'b')),
  feel mood,
  other TEXT CHECK (other <> 'x'),
  unlisted VARCHAR CHECK (unlisted NOT IN ('a', 'b')),
  either VARCHAR CHECK (either = 'a' OR either = 'b'),
  wrapped VARCHAR CHECK (lower(wrapped) IN ('a', 'b')),
  unknown VARCHAR CHECK (unknown IN ('a', NULL)),
  num INTEGER CHECK (num IN (1, 2)),
  low TEXT, high TEXT, CHECK (low = ANY (ARRAY[high, 'a'])),
  plain TEXT
)`);
			const [table] = await describeTables(app, ['things']);

			const values = Object.fromEntries(
				(table?.columns ?? []).map((column) => [column.name, columnSpec(column).values]),
			);

			const hostile = ["it's", 'a, b', "x'::text", 'back\\slash'];

			expect(values).toEqual({
				t: ['web', 'store'],
				quoted: hostile,
				Only: ['one'],
				v: hostile,
				'Sole v': ['one'],
				c: undefined,
				long: ['ab'],
				spaced: undefined,
				narrowed: undefined,
				cast_num: undefined,
				cast_id: undefined,
				d: ['a', 'b'],
				feel: ['calm', 'busy'],
				other: undefined,
				unlisted: undefined,
				either: undefined,
				wrapped: undefined,
				unknown: undefined,
				num: undefined,
				low: undefined,
				high: undefined,
				plain: undefined,
			});
			// The catalogue's own expressions never leave the reader.
			expect(JSON.stringify(table)).not.toContain('CHECK');
		} finally {
			await sql.close();
		}
	});
});
