import { describe, expect, test } from 'bun:test';

import { BaseRepository } from '@getstrata/core/database/baseRepository';
import { defineModel, defineRepository } from '@getstrata/core/database/definitions';
import { Model, op } from '@getstrata/core/database/model';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';

import { IN_ARRAY_THRESHOLD } from '../../../src/core/database/queryMembership';
import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';
import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

type Row = { id: number; big: string | null; amount: string | null; title: string | null };

const table = defineTable<Row, 'id'>({
	name: 'exact_rows',
	primaryKey: 'id',
	columns: ['id', 'big', 'amount', 'title'],
});

class ExactRow extends Model<Row, 'id'> {}

const rows = defineRepository({
	name: 'exactRows',
	table,
	dependencies: [],
	create: (binding) => new BaseRepository(binding),
});

const ExactRowDefinition = defineModel({
	name: 'ExactRow',
	repository: rows,
	dependencies: [],
	attributes: { timestamps: false, fillable: ['big', 'amount', 'title'] },
	construct: (state, binding) => new ExactRow(state, binding),
});

// 2^53 + 1 is not a double: as a JavaScript number it is 2^53, and bound as float8 it
// equals the BIGINT rows 2^53 and 2^53 + 1 alike.
const NEIGHBOURS = ['9007199254740992', '9007199254740993', '9007199254740995'];

async function fixture(work: (db: DatabaseSession) => Promise<void>): Promise<void> {
	await withIsolatedBoundDatabase(
		'b_exact_operands',
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
				repositories: [rows],
				models: [ExactRowDefinition],
			},
		},
		async (db) => {
			await db.execute({
				text: 'CREATE TABLE exact_rows (id SERIAL PRIMARY KEY, big BIGINT, amount NUMERIC, title TEXT)',
				params: [],
			});
			await db.execute({
				text: `INSERT INTO exact_rows (big, title) VALUES ${NEIGHBOURS.map((big) => `(${big}, 'n')`).join(', ')}`,
				params: [],
			});
			await work(db);
		},
	);
}

async function bigs(db: DatabaseSession): Promise<string[]> {
	const found = await db.execute<{ big: string; title: string }>({
		text: 'SELECT big::text AS big, title FROM exact_rows ORDER BY id',
		params: [],
	});

	return found.map(({ big, title }) => `${big}:${title}`);
}

/** A terminal may refuse while composing (a throw) or while running (a rejection). */
async function refused(work: () => unknown, message: string | RegExp): Promise<void> {
	await expect((async () => work())()).rejects.toThrow(message);
}

const INEXACT = /is not an exact number \(.+\): .*Pass a bigint or a string instead\./;

const UNSAFE = [2 ** 53 + 1, 2 ** 60, -(2 ** 60), Number.NaN, Number.POSITIVE_INFINITY];

describe('ORM numbers bind exactly or not at all', () => {
	test('unsafe integers, NaN and Infinity are refused on every filter path before SQL', async () => {
		await fixture(async (db) => {
			const Rows = db.model(ExactRowDefinition);

			const before = await bigs(db);

			for (const value of UNSAFE) {
				const filters = [
					{ big: value },
					{ big: op({ eq: value }) },
					{ big: op({ ne: value }) },
					{ big: op({ gt: value }) },
					{ big: op({ gte: value }) },
					{ big: op({ lt: value }) },
					{ big: op({ lte: value }) },
					{ big: op({ in: [1, value] }) },
					{ big: op({ notIn: [value] }) },
					{ big: op({ notIn: [value, ...Array(IN_ARRAY_THRESHOLD).fill(1)] }) },
					{ big: op({ in: [value, ...Array(IN_ARRAY_THRESHOLD).fill(1)] }) },
				];

				for (const where of filters) {
					await refused(() => Rows.query().whereDynamic(where).get(), INEXACT);
					await refused(
						() => Rows.query().whereDynamic(where).update({ title: 'changed' }),
						INEXACT,
					);
					await refused(() => Rows.query().whereDynamic(where).delete(), INEXACT);
				}

				await refused(
					() => Rows.query().whereExists('SELECT 1 WHERE $1::float8 > 0', [value]).get(),
					INEXACT,
				);
			}

			expect(await bigs(db)).toEqual(before);
		});
	});

	test('writes refuse inexact numbers; bigints and strings stay exact', async () => {
		await fixture(async (db) => {
			const Rows = db.model(ExactRowDefinition);

			for (const value of UNSAFE) {
				await refused(() => Rows.create({ big: value as never }), INEXACT);
				await refused(
					() =>
						Rows.query()
							.where({ id: 1 })
							.update({ amount: value as never }),
					INEXACT,
				);
			}

			expect(await Rows.query().count()).toBe(3);
			const created = await Rows.create({
				big: 1152921504606846977n as never,
				amount: '1152921504606846977.5',
			});

			const stored = await db.execute<{ big: string; amount: string }>({
				text: 'SELECT big::text AS big, amount::text AS amount FROM exact_rows WHERE id = $1',
				params: [created.get('id')],
			});

			expect(stored).toEqual([{ big: '1152921504606846977', amount: '1152921504606846977.5' }]);

			const exact = await Rows.query()
				.whereDynamic({ big: '9007199254740993' })
				.update({ title: 'exact' });

			expect(exact).toBe(1);
			expect(await Rows.query().whereDynamic({ big: 9007199254740995n }).delete()).toBe(1);
			expect(await bigs(db)).toEqual([
				'9007199254740992:n',
				'9007199254740993:exact',
				'1152921504606846977:null',
			]);
		});
	});

	test('a NUL character is refused in text values and filters before PostgreSQL rejects it', async () => {
		await fixture(async (db) => {
			const Rows = db.model(ExactRowDefinition);

			await refused(
				() => Rows.create({ title: 'a\0b' }),
				'Query parameter cannot contain a NUL character (U+0000).',
			);
			await refused(
				() => Rows.query().where({ title: 'a\0b' }).get(),
				'WHERE value for title cannot contain a NUL character (U+0000).',
			);
			await refused(
				() =>
					Rows.query()
						.where({ title: op({ ilike: '%\0%' }) })
						.get(),
				'WHERE ilike operand for title cannot contain a NUL character (U+0000).',
			);
			expect(await Rows.query().count()).toBe(3);
		});
	});

	test('whereExists keeps a quoted $1 literal and binds its own parameter after earlier filters', async () => {
		await fixture(async (db) => {
			const Rows = db.model(ExactRowDefinition);

			const exists = "SELECT 1 WHERE $1::text = '$1'";

			expect(await Rows.query().whereExists(exists, ['$1']).count()).toBe(3);
			expect(
				await Rows.query()
					.where({ title: 'n' })
					.whereDynamic({ id: op({ gte: 2 }) })
					.whereExists(exists, ['$1'])
					.count(),
			).toBe(2);
			await refused(
				() => Rows.query().where({ id: 1 }).whereExists('SELECT 1 WHERE $2::int = 1', [1]).get(),
				'Raw subquery placeholder $2 has no parameter; the fragment binds 1.',
			);
		});
	});
});
