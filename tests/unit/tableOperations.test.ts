import { describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import {
	belongsTo,
	hasMany,
	hasManyThrough,
	indexHasManyRelation,
} from '#core/database/relationships';
import { defineTable } from '#core/database/table';
import { NotFoundError } from '#core/errors/http';
import { errorResponse } from '#core/http/response';

import {
	delegateOrmTerminal,
	getBindingPorts,
	ormTerminalRun,
} from '../../src/core/database/ormInternal';
import { getTableBinding, TableQuery } from '../../src/core/database/tableQuery';
import { withBoundDatabase, withTables } from '../helpers/boundTableHarness';
import type { DatabaseConnection } from '../helpers/databaseConnection';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

type CrewMember = {
	id: number;
	name: string;
	squad_id: number;
	is_active: boolean;
};

type Squad = {
	id: number;
	label: string;
};

const crewMemberTable = defineTable<CrewMember, 'id'>({
	name: 'crew_member',
	primaryKey: 'id',
	columns: ['id', 'name', 'squad_id', 'is_active'],
	defaultOrderBy: { column: 'id', direction: 'ASC' },
});

const squadHasManyCrewMembers = hasMany<Squad, CrewMember, 'id', 'squad_id'>({
	name: 'crewMembers',
	localKey: 'id',
	foreignKey: 'squad_id',
});

class FakeConnection implements DatabaseConnection {
	readonly calls: Array<{ query: string; params: readonly unknown[] }> = [];
	private readonly responses: unknown[][] = [];

	queue(rows: unknown[]): void {
		this.responses.push(rows);
	}

	async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
		this.calls.push({ query, params: [...params] });

		return (this.responses.shift() ?? []) as T[];
	}
}

describe('table operations', () => {
	test('creates records with returning columns', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewMemberTable] as const, async ([table]) => {
			const createdRecord: CrewMember = {
				id: 7,
				name: 'Trillian Astra',
				squad_id: 2,
				is_active: true,
			};

			connection.queue([createdRecord]);

			const result = await table.create(createdRecord);

			expect(result).toEqual(createdRecord);
			expect(connection.calls[0]).toEqual({
				query:
					'INSERT INTO "crew_member" ("id", "name", "squad_id", "is_active") VALUES ($1, $2, $3, $4) RETURNING "crew_member"."id", "crew_member"."name", "crew_member"."squad_id", "crew_member"."is_active"',
				params: [7, 'Trillian Astra', 2, true],
			});
		});
	});

	test('updates records by id and returns the updated row', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewMemberTable] as const, async ([table]) => {
			const updatedRecord: CrewMember = {
				id: 7,
				name: 'Zaphod Beeblebrox',
				squad_id: 2,
				is_active: false,
			};

			connection.queue([updatedRecord]);

			const result = await table.updateById(7, {
				name: 'Zaphod Beeblebrox',
				is_active: false,
			});

			expect(result).toEqual(updatedRecord);
			expect(connection.calls[0]).toEqual({
				query:
					'UPDATE "crew_member" SET "name" = $1, "is_active" = $2 WHERE "id" = $3 RETURNING "crew_member"."id", "crew_member"."name", "crew_member"."squad_id", "crew_member"."is_active"',
				params: ['Zaphod Beeblebrox', false, 7],
			});
		});
	});

	test('deletes records by id and reports whether a row was removed', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewMemberTable] as const, async ([table]) => {
			connection.queue([{ deleted_id: 7 }]);
			connection.queue([]);

			expect(await table.deleteById(7)).toBe(true);
			expect(await table.deleteById(999)).toBe(false);
			expect(connection.calls[0]).toEqual({
				query: 'DELETE FROM "crew_member" WHERE "id" = $1 RETURNING "id" AS "deleted_id"',
				params: [7],
			});
			expect(connection.calls[1]).toEqual({
				query: 'DELETE FROM "crew_member" WHERE "id" = $1 RETURNING "id" AS "deleted_id"',
				params: [999],
			});
		});
	});

	test('throws custom errors when findByIdOrThrow cannot resolve a record', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewMemberTable] as const, async ([table]) => {
			connection.queue([]);

			await expect(
				table.findByIdOrThrow(404, (id) => new NotFoundError(`Crew member ${id} not found.`)),
			).rejects.toThrow('Crew member 404 not found.');
			expect(connection.calls[0]).toEqual({
				query:
					'SELECT "crew_member"."id", "crew_member"."name", "crew_member"."squad_id", "crew_member"."is_active" FROM "crew_member" WHERE "crew_member"."id" = $1 ORDER BY "crew_member"."id" ASC LIMIT 1',
				params: [404],
			});
		});
	});

	test('paginates records with total metadata', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewMemberTable] as const, async ([table]) => {
			connection.queue([{ count: '25' }]);
			connection.queue([
				{ id: 11, name: 'Arthur', squad_id: 1, is_active: true },
				{ id: 12, name: 'Ford', squad_id: 1, is_active: true },
			]);

			const result = await table.paginate({ page: 2, perPage: 10 });

			expect(result.meta).toEqual({
				page: 2,
				per_page: 10,
				total: 25,
				last_page: 3,
			});
			expect(result.data).toHaveLength(2);
			expect(connection.calls).toHaveLength(2);
			expect(connection.calls[1]).toEqual({
				query:
					'SELECT "crew_member"."id", "crew_member"."name", "crew_member"."squad_id", "crew_member"."is_active" FROM "crew_member" ORDER BY "crew_member"."id" ASC LIMIT 10 OFFSET 10',
				params: [],
			});
		});
	});

	test('skips the row query when the filtered total is zero', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewMemberTable] as const, async ([table]) => {
			connection.queue([{ count: '0' }]);
			const result = await table.paginate({ page: 2, perPage: 10 });

			expect(result.data).toEqual([]);
			expect(result.meta.total).toBe(0);
			expect(connection.calls).toHaveLength(1);
		});
	});

	test('keeps a two-query budget on a deep descending filtered page', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewMemberTable] as const, async ([table]) => {
			connection.queue([{ count: '50000' }]);
			connection.queue([{ id: 8, name: 'Zaphod', squad_id: 1, is_active: true }]);
			const result = await table
				.where({ squad_id: 1 })
				.orderBy({ id: 'desc' })
				.paginate({ page: 4001, perPage: 10 });

			expect(result.data.map((row) => row.id)).toEqual([8]);
			expect(connection.calls).toHaveLength(2);
			expect(connection.calls[1]?.query).toContain('"crew_member"."squad_id" = $1');
			expect(connection.calls[1]?.query).toContain(
				'ORDER BY "crew_member"."id" DESC LIMIT 10 OFFSET 40000',
			);
			expect(connection.calls[1]?.params).toEqual([1]);
		});
	});

	test('keeps the row-query budget for an out-of-range page', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewMemberTable] as const, async ([table]) => {
			connection.queue([{ count: '1' }]);
			connection.queue([]);
			const result = await table.paginate({ page: 3, perPage: 10 });

			expect(result.data).toEqual([]);
			expect(connection.calls).toHaveLength(2);
			expect(connection.calls[1]?.query).toContain('LIMIT 10 OFFSET 20');
		});
	});

	test('eager loads hasMany relations for multiple parents in one query', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewMemberTable] as const, async ([table]) => {
			const squads: Squad[] = [
				{ id: 1, label: 'Alpha' },
				{ id: 2, label: 'Beta' },
			];

			const crewMembers: CrewMember[] = [
				{ id: 1, name: 'Arthur Dent', squad_id: 1, is_active: true },
				{ id: 2, name: 'Ford Prefect', squad_id: 1, is_active: true },
			];

			connection.queue(crewMembers);

			const groups = await table.loadHasManyForParents(squads, squadHasManyCrewMembers);

			expect(groups.get(1)).toEqual(crewMembers);
			expect(groups.get(2)).toEqual([]);
			expect(connection.calls[0]).toEqual({
				query:
					'SELECT "crew_member"."id", "crew_member"."name", "crew_member"."squad_id", "crew_member"."is_active" FROM "crew_member" WHERE "crew_member"."squad_id" IN ($1, $2) ORDER BY "crew_member"."id" ASC',
				params: [1, 2],
			});
		});
	});

	test('loads hasManyThrough rows through an intermediate table', async () => {
		type Department = { id: number };

		type Application = { id: number; position_id: number; title: string };

		const applicationTable = defineTable<Application, 'id'>({
			name: 'applications',
			primaryKey: 'id',
			columns: ['id', 'position_id', 'title'],
		});

		const relation = hasManyThrough<
			Department,
			Application,
			'id',
			'department_id',
			'id',
			'position_id'
		>({
			name: 'applications',
			throughTable: 'positions',
			localKey: 'id',
			firstKey: 'department_id',
			secondLocalKey: 'id',
			secondKey: 'position_id',
		});

		const connection = new FakeConnection();

		await withTables(connection, [applicationTable] as const, async ([table]) => {
			connection.queue([
				{ id: 10, position_id: 4, title: 'A', __through_parent_id: 1 },
				{ id: 11, position_id: 5, title: 'B', __through_parent_id: 2 },
			]);

			const grouped = await table.loadHasManyThroughForParents(
				[{ id: 1 }, { id: 2 }, { id: 3 }],
				relation,
			);

			expect(grouped.get(1)).toEqual([{ id: 10, position_id: 4, title: 'A' }]);
			expect(grouped.get(2)).toEqual([{ id: 11, position_id: 5, title: 'B' }]);
			expect(grouped.get(3)).toEqual([]);
			expect(connection.calls[0]?.query).toContain('INNER JOIN "positions"');
			expect(connection.calls[0]?.query).toContain('"positions"."department_id" IN ($1, $2, $3)');
			expect(connection.calls[0]?.params).toEqual([1, 2, 3]);
		});
	});

	test('findHasManyThrough returns the matching far rows for one parent', async () => {
		type Department = { id: number };

		type Application = { id: number; position_id: number; title: string };

		const applicationTable = defineTable<Application, 'id'>({
			name: 'applications',
			primaryKey: 'id',
			columns: ['id', 'position_id', 'title'],
		});

		const relation = hasManyThrough<
			Department,
			Application,
			'id',
			'department_id',
			'id',
			'position_id'
		>({
			name: 'applications',
			throughTable: 'positions',
			localKey: 'id',
			firstKey: 'department_id',
			secondLocalKey: 'id',
			secondKey: 'position_id',
		});

		const connection = new FakeConnection();

		await withTables(connection, [applicationTable] as const, async ([table]) => {
			connection.queue([{ id: 10, position_id: 4, title: 'A', __through_parent_id: 1 }]);

			const rows = await table.findHasManyThrough(1, relation, { where: { title: 'A' } });

			expect(rows).toEqual([{ id: 10, position_id: 4, title: 'A' }]);
			expect(connection.calls[0]?.query).toContain('"applications"."title" = $2');
			expect(connection.calls[0]?.query).toContain('"positions"."department_id" IN ($1)');
			expect(connection.calls[0]?.params).toEqual([1, 'A']);
		});
	});

	test('loadHasManyThroughForParents returns an empty map without querying', async () => {
		type Department = { id: number };

		type Application = { id: number; position_id: number; title: string };

		const applicationTable = defineTable<Application, 'id'>({
			name: 'applications',
			primaryKey: 'id',
			columns: ['id', 'position_id', 'title'],
		});

		const relation = hasManyThrough<
			Department,
			Application,
			'id',
			'department_id',
			'id',
			'position_id'
		>({
			name: 'applications',
			throughTable: 'positions',
			localKey: 'id',
			firstKey: 'department_id',
			secondLocalKey: 'id',
			secondKey: 'position_id',
		});

		const connection = new FakeConnection();

		await withTables(connection, [applicationTable] as const, async ([table]) => {
			const grouped = await table.loadHasManyThroughForParents([], relation);

			expect(grouped.size).toBe(0);
			expect(connection.calls).toHaveLength(0);
		});
	});

	test('hasManyThrough respects soft-delete scopes', async () => {
		type Department = { id: number };

		type Application = { id: number; position_id: number; title: string; deleted_at: Date | null };

		const applicationTable = defineTable<Application, 'id'>({
			name: 'applications',
			primaryKey: 'id',
			columns: ['id', 'position_id', 'title', 'deleted_at'],
			softDeletes: true,
		});

		const relation = hasManyThrough<
			Department,
			Application,
			'id',
			'department_id',
			'id',
			'position_id'
		>({
			name: 'applications',
			throughTable: 'positions',
			localKey: 'id',
			firstKey: 'department_id',
			secondLocalKey: 'id',
			secondKey: 'position_id',
		});

		const connection = new FakeConnection();

		await withTables(connection, [applicationTable] as const, async ([table]) => {
			connection.queue([]);
			await table.loadHasManyThroughForParents([{ id: 1 }], relation);
			expect(connection.calls.at(-1)?.query).toContain('"applications"."deleted_at" IS NULL');

			connection.queue([]);
			await table.loadHasManyThroughForParents([{ id: 1 }], relation, { withTrashed: true });
			expect(connection.calls.at(-1)?.query).not.toContain('IS NULL');
			expect(connection.calls.at(-1)?.query).not.toContain('IS NOT NULL');

			connection.queue([]);
			await table.loadHasManyThroughForParents([{ id: 1 }], relation, { onlyTrashed: true });
			expect(connection.calls.at(-1)?.query).toContain('"applications"."deleted_at" IS NOT NULL');
		});
	});

	test('findByIdOrThrow uses the default missing-record error', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewMemberTable] as const, async ([table]) => {
			connection.queue([]);

			await expect(table.findByIdOrThrow(404)).rejects.toThrow('crew_member 404 was not found.');
		});
	});

	test('findByIds returns unique matching rows and skips empty id lists', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewMemberTable] as const, async ([table]) => {
			expect(await table.findByIds([])).toEqual([]);
			expect(connection.calls).toHaveLength(0);

			connection.queue([{ id: 1, name: 'Arthur', squad_id: 1, is_active: true }]);
			const rows = await table.findByIds([1, 1]);

			expect(rows).toHaveLength(1);
			expect(connection.calls[0]?.query).toContain('IN');
		});
	});

	test('projects averages, grouped counts, and hasMany lookups', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewMemberTable] as const, async ([table]) => {
			connection.queue([{ value: '2.4' }]);
			expect(await table.avg('squad_id')).toBe('2.4');

			connection.queue([{ value: 1, count: '2' }]);
			expect(await table.countGroupedBy('squad_id')).toEqual([{ value: 1, count: 2 }]);

			connection.queue([{ id: 1, name: 'Arthur', squad_id: 1, is_active: true }]);
			expect(await table.findByHasManyRelation(squadHasManyCrewMembers, 1)).toEqual([
				{ id: 1, name: 'Arthur', squad_id: 1, is_active: true },
			]);
		});
	});
});

test('empty parent loads and invalid chunk/page bounds never query the database', async () => {
	const connection = new FakeConnection();

	await withTables(connection, [crewMemberTable] as const, async ([table]) => {
		expect(await table.loadHasManyForParents([], squadHasManyCrewMembers)).toEqual(new Map());
		for (const count of [0, -1, 1.5]) {
			await expect(table.chunk(count, async () => undefined)).rejects.toThrow('Chunk size');
			await expect(table.chunkById(count, async () => undefined)).rejects.toThrow('Chunk size');
			await expect(table.cursorPaginate({ perPage: count })).rejects.toThrow('Cursor page size');
		}

		expect(connection.calls).toEqual([]);
	});
});

test('missing writes and lookups preserve their documented absence results', async () => {
	const connection = new FakeConnection();

	await withTables(connection, [crewMemberTable] as const, async ([table]) => {
		let creationFailure: Error | undefined;

		await assert.rejects(
			table.create({ name: 'missing', squad_id: 1, is_active: true }),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.equal(error.constructor, Error);
				assert.equal(error.message, 'Insert into crew_member did not return a record.');
				assert.equal('status' in error, false);
				creationFailure = error;

				return true;
			},
		);
		assert.ok(creationFailure);
		const response = errorResponse(creationFailure);

		assert.equal(response.status, 500);
		assert.equal(response.headers.get('Cache-Control'), 'no-store');
		assert.deepEqual(await response.json(), {
			error: 'Internal server error.',
			code: 'internal_error',
		});
		await expect(table.findByIdOrThrow(404, () => new Error('custom missing'))).rejects.toThrow(
			'custom missing',
		);
		await expect(
			table.updateByIdOrThrow(404, { name: 'missing' }, () => new Error('custom update missing')),
		).rejects.toThrow('custom update missing');
		await expect(table.updateByIdOrThrow(404, { name: 'missing' })).rejects.toMatchObject({
			message: 'crew_member 404 not found.',
			record: { model: 'crew_member', id: '404' },
		});
		expect(await table.deleteById(404)).toBe(false);
		expect(await table.updateById(404, { name: 'absent' })).toBeNull();
	});
});

test('unmatched children cannot attach to an unrelated supplied parent', () => {
	const result = indexHasManyRelation(
		[{ id: 1, label: 'one' }],
		[{ id: 8, name: 'outside', squad_id: 2, is_active: true }],
		squadHasManyCrewMembers,
	);

	expect(result).toEqual(new Map([[1, []]]));
});

test('empty belongs-to loads do not query related tables', async () => {
	const connection = new FakeConnection();

	const squadTable = defineTable<Squad, 'id'>({
		name: 'squad',
		primaryKey: 'id',
		columns: ['id', 'label'],
	});

	await withTables(connection, [crewMemberTable, squadTable] as const, async ([table, parent]) => {
		const relation = belongsTo<CrewMember, Squad, 'squad_id', 'id'>({
			name: 'squad',
			foreignKey: 'squad_id',
			ownerKey: 'id',
		});

		expect(await table.loadBelongsToForParents([], relation, parent)).toEqual(new Map());
		expect(connection.calls).toEqual([]);
	});
});

class TransactionalAdapterFixture extends FakeConnection {
	commits = 0;
	rollbacks = 0;
	async begin<T>(work: (connection: this) => Promise<T>): Promise<T> {
		try {
			const result = await work(this);

			this.commits++;

			return result;
		} catch (error) {
			this.rollbacks++;
			throw error;
		}
	}
}

test('row-locked chunk scans retain their query contract when there are no matching rows', async () => {
	const connection = new TransactionalAdapterFixture();

	await withTables(connection, [crewMemberTable] as const, async ([_table], database) => {
		let visited = false;

		await database.transaction((tx) =>
			tx
				.table(crewMemberTable)
				.lockForUpdate()
				.chunk(2, async () => {
					visited = true;
				}),
		);
		expect(visited).toBe(false);
		expect(connection.calls).toHaveLength(1);
		expect(connection.calls[0]?.query).toContain('FOR UPDATE');
	});
});

test('eager tables must share the exact live session', async () => {
	const connection = new FakeConnection();

	const squadTable = defineTable<Squad, 'id'>({
		name: 'squad',
		primaryKey: 'id',
		columns: ['id', 'label'],
	});

	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES, other: UNOPENED_POSTGRES },
			},
			connection,
		},
		(database) => {
			const squads = database.table(squadTable);

			const others = database.connection('other').table(crewMemberTable);

			expect(() => squads.withHasMany('crewMembers', squadHasManyCrewMembers, others)).toThrow(
				'Related tables must belong to the exact same live session.',
			);
			expect(connection.calls).toEqual([]);
		},
	);
});

test('chunk scans recognize explicit primary-key orders without using offsets', async () => {
	for (const orderBy of [
		[{ column: 'id', direction: 'asc' }],
		{ id: 'asc', name: undefined },
	] as const) {
		const connection = new FakeConnection();

		const rows = [10, 11].map((id) => ({
			id,
			name: 'member',
			squad_id: 1,
			is_active: true,
			__strata_keyset_0: String(id),
		}));

		connection.queue(rows.slice(0, 1));
		connection.queue(rows.slice(1));
		await withTables(connection, [crewMemberTable] as const, async ([table]) => {
			const seen: number[] = [];

			await table
				.orderBy(Array.isArray(orderBy) ? [...orderBy] : { id: 'asc', name: undefined })
				.chunk(1, async (rows) => {
					seen.push(...rows.map((row) => row.id));
				});
			expect(seen).toEqual([10, 11]);
			// The third batch comes back empty and ends the walk.
			expect(connection.calls).toHaveLength(3);
			expect(connection.calls[1]?.query).not.toContain('OFFSET');
			expect(connection.calls[1]?.params).toContain('10');
		});
	}
});

test('a joined chunk scan that skips locked rows is refused before its first statement', async () => {
	const connection = new TransactionalAdapterFixture();

	await withTables(connection, [crewMemberTable] as const, async ([_table], database) => {
		await database.transaction(async (tx) => {
			const joined = tx
				.table(crewMemberTable)
				.join('crew_member.squad_id', 'squad.id')
				.lockForUpdate({ wait: 'skipLocked' });

			await expect(joined.lazy(2).next()).rejects.toThrow('cannot skip locked rows');
			await expect(joined.chunk(2, async () => undefined)).rejects.toThrow(
				'cannot skip locked rows',
			);
		});
		expect(connection.calls).toEqual([]);
	});
});

test('initial table predicates survive keyed reads, cursor boundaries and scope grouping', async () => {
	const connection = new FakeConnection();

	await withTables(connection, [crewMemberTable] as const, async ([table]) => {
		const query = new TableQuery(getTableBinding(table), { squad_id: 7 });

		await query.findById(23);
		expect(connection.calls[0]?.params).toEqual([23, 7]);
		expect(connection.calls[0]?.query).toContain('"crew_member"."id" = $1 AND');
		await query.cursorPaginate({ perPage: 2, cursor: 15 });
		expect(connection.calls[1]?.query).toContain('"crew_member"."squad_id" = $1');
		expect(connection.calls[1]?.params.slice(0, 2)).toEqual([7, 15]);
		await query.clone().protectWhere().where({ id: 5 }).orWhere({ id: 8 }).get();
		expect(connection.calls[2]?.params).toEqual([7, 5, 8]);
		expect(connection.calls[2]?.query).toContain(' AND (');
		await expect(query.updateById(1, { name: 'unsafe' })).rejects.toThrow('fresh table query');
		expect(connection.calls).toHaveLength(3);
	});
});

test('scalar aggregates reject grouped and locked plans before SQL', async () => {
	const connection = new FakeConnection();

	await withTables(connection, [crewMemberTable] as const, async ([table]) => {
		await expect(table.clone().groupBy(['squad_id']).sum('id')).rejects.toThrow('ungrouped rows');
		await expect(table.lockForUpdate().max('id')).rejects.toThrow('row locks');
		expect(connection.calls).toEqual([]);
	});
});

test('a table binding selected on a transaction follows that exact branch and expires with it', async () => {
	const connection = new FakeConnection();

	await withTables(connection, [crewMemberTable] as const, async ([table], database) => {
		const source = getTableBinding(table);

		const { child, select } = await database.transaction(async (tx) => {
			const binding = getBindingPorts(source).onSession(tx);

			expect(binding).toBe(getTableBinding(tx.table(crewMemberTable)));
			expect(binding).not.toBe(source);
			expect(binding.session).toBe(tx);

			const mutable = { ...crewMemberTable };

			const first = tx.table(mutable);

			mutable.name = 'other_crew';
			expect(tx.table(mutable).getTable().name).toBe('other_crew');
			expect(first.getTable().name).toBe(crewMemberTable.name);

			return { child: new TableQuery(binding), select: () => tx.table(crewMemberTable) };
		});

		expect(select).toThrow('Database transaction scope is not active');
		await expect(child.get()).rejects.toThrow();
		expect(connection.calls).toEqual([]);
		expect(await table.get()).toEqual([]);
		expect(connection.calls).toHaveLength(1);
	});
});

test('an overridden query terminal must enter its execution owner instead of consuming an internal delegation', async () => {
	const owner = {};

	let admissions = 0;

	const run = async <T>(work: () => T | Promise<T>) => {
		admissions++;

		return await work();
	};

	function override(this: object, value: string) {
		expect(this).toBe(owner);

		return ormTerminalRun(this, run, () => {
			throw new Error('unexpected shortcut');
		})(() => value);
	}

	expect(await delegateOrmTerminal(owner, override, TableQuery.prototype.get, 'row')).toBe('row');
	expect(admissions).toBe(1);
});
