import { describe, expect, test } from 'bun:test';

import { belongsTo, hasMany, hasManyThrough } from '@getstrata/core/database/relationships';
import { defineTable } from '@getstrata/core/database/table';

import type { DatabaseConnection } from '../../src/core/database/connectionContracts';
import { withTables } from '../helpers/boundTableHarness';

type Squad = { id: number; label: string };

type Member = { id: number; name: string; squad_id: number };

const squadTable = defineTable<Squad, 'id'>({
	name: 'squad',
	primaryKey: 'id',
	columns: ['id', 'label'],
});

const memberTable = defineTable<Member, 'id'>({
	name: 'member',
	primaryKey: 'id',
	columns: ['id', 'name', 'squad_id'],
});

const squadHasMembers = hasMany<Squad, Member, 'id', 'squad_id'>({
	name: 'members',
	localKey: 'id',
	foreignKey: 'squad_id',
});

const memberBelongsToSquad = belongsTo<Member, Squad, 'squad_id', 'id'>({
	name: 'squad',
	foreignKey: 'squad_id',
	ownerKey: 'id',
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

describe('TableQuery', () => {
	test('eager-loaded queries cannot perform conditional writes', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [squadTable, memberTable] as const, async ([squads, members]) => {
			const query = squads.where({ id: 1 }).withHasMany('members', squadHasMembers, members);

			await expect(query.delete()).rejects.toThrow(
				'Conditional writes do not support eager loading.',
			);
			expect(connection.calls).toEqual([]);
		});
	});

	test('withHasMany attaches related rows by foreign key', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [squadTable, memberTable] as const, async ([squads, members]) => {
			connection.queue([{ id: 1, label: 'Alpha' }]);
			connection.queue([
				{ id: 10, name: 'Ripley', squad_id: 1 },
				{ id: 11, name: 'Hicks', squad_id: 1 },
			]);

			const rows = await squads
				.orderBy({ id: 'asc' })
				.withHasMany('members', squadHasMembers, members)
				.get();

			expect(rows).toHaveLength(1);
			expect(rows[0]?.members).toEqual([
				{ id: 10, name: 'Ripley', squad_id: 1 },
				{ id: 11, name: 'Hicks', squad_id: 1 },
			]);
			expect(connection.calls).toHaveLength(2);
		});
	});

	test('attaches relations to supplied rows without reloading or mutating them', async () => {
		const connection = new FakeConnection();

		const row = Object.freeze({ id: 1, label: 'Alpha' });

		const child = { id: 10, name: 'Ripley', squad_id: 1 };

		await withTables(connection, [squadTable, memberTable] as const, async ([squads, members]) => {
			connection.queue([child]);
			const rows = await squads
				.withHasMany('members', squadHasMembers, members)
				.attachToRows([row]);

			expect(rows).toEqual([{ ...row, members: [child] }]);
			expect(row).not.toHaveProperty('members');
			expect(connection.calls).toHaveLength(1);
			expect(connection.calls[0]?.query).toContain('member');
		});
	});

	test('withBelongsTo attaches parent rows', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [squadTable, memberTable] as const, async ([squads, members]) => {
			connection.queue([{ id: 10, name: 'Ripley', squad_id: 1 }]);
			connection.queue([{ id: 1, label: 'Alpha' }]);

			const rows = await members.withBelongsTo('squad', memberBelongsToSquad, squads).get();

			expect(rows[0]?.squad).toEqual({ id: 1, label: 'Alpha' });
		});
	});

	test('supports where, limit, and first', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [squadTable] as const, async ([squads]) => {
			connection.queue([{ id: 2, label: 'Bravo' }]);

			const row = await squads.where({ id: 2 }).limit(1).first();

			expect(row?.label).toBe('Bravo');
			expect(connection.calls[0]?.query).toContain('LIMIT 1');
		});
	});

	test('returns empty arrays without extra queries when no parents match', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [squadTable, memberTable] as const, async ([squads, members]) => {
			connection.queue([]);

			const rows = await squads.withHasMany('members', squadHasMembers, members).get();

			expect(rows).toEqual([]);
			expect(connection.calls).toHaveLength(1);
		});
	});

	test('supports orWhere, offset, joins, groupBy, having, and paginate', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [squadTable] as const, async ([squads]) => {
			connection.queue([{ count: 6 }]);
			connection.queue([{ id: 6, label: 'Alpha' }]);

			const page = await squads
				.clone()
				.where({ id: 1 })
				.orWhere({ label: 'Alpha' })
				.orWhere((builder) => builder.where({ id: 2 }))
				.orWhere((builder) => {
					builder.where({ id: 3 });
				})
				.offset(5)
				.join('squad.id', 'member.squad_id')
				.leftJoin('squad.id', 'team.squad_id')
				.leftJoin('squad.label', 'team.label')
				.groupBy(['id', 'label'])
				.having({ label: 'Alpha' })
				.orderBy({ id: 'asc' })
				.paginate({ page: 1, perPage: 10 });

			expect(page.data).toEqual([{ id: 6, label: 'Alpha' }]);
			expect(page.meta).toEqual({ page: 1, per_page: 10, total: 1, last_page: 1 });
			expect(connection.calls).toHaveLength(2);
			for (const { query } of connection.calls) {
				expect(query.match(/LEFT JOIN "team"/g)).toHaveLength(1);
				expect(query).toContain(
					'LEFT JOIN "team" ON "squad"."id" = "team"."squad_id" AND "squad"."label" = "team"."label"',
				);
			}

			expect(connection.calls[1]?.query).toContain('LIMIT 10 OFFSET 5');
		});
	});

	test('whereNull, whereNotNull, whereIn, and whereExists compile SQL filters', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [squadTable] as const, async ([squads]) => {
			connection.queue([]);
			await squads.clone().whereNull('label').get();
			expect(connection.calls.at(-1)?.query).toContain('IS NULL');

			connection.queue([]);
			await squads.clone().whereNotNull('label').get();
			expect(connection.calls.at(-1)?.query).toContain('IS NOT NULL');

			connection.queue([]);
			await squads.clone().whereIn('id', [1, 2]).get();
			expect(connection.calls.at(-1)?.query).toContain('IN');

			connection.queue([]);
			await squads
				.clone()
				.whereExists('SELECT 1 FROM member WHERE member.squad_id = squad.id', [])
				.get();
			expect(connection.calls.at(-1)?.query).toContain('EXISTS');

			connection.queue([]);
			await squads
				.clone()
				.whereNotExists(
					'SELECT 1 FROM member WHERE member.squad_id = squad.id AND member.id = $1',
					[9],
				)
				.get();
			expect(connection.calls.at(-1)?.query).toContain('NOT EXISTS');
		});
	});

	test('withHasManyThrough attaches far rows through an intermediate table', async () => {
		type Department = { id: number; name: string };

		type Application = { id: number; position_id: number; title: string };

		const departmentTable = defineTable<Department, 'id'>({
			name: 'departments',
			primaryKey: 'id',
			columns: ['id', 'name'],
		});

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

		await withTables(
			connection,
			[departmentTable, applicationTable] as const,
			async ([departments, applications]) => {
				connection.queue([{ id: 1, name: 'Engineering' }]);
				connection.queue([{ id: 10, position_id: 4, title: 'A', __through_parent_id: 1 }]);

				const rows = await departments
					.withHasManyThrough('applications', relation, applications)
					.get();

				expect(rows[0]?.applications).toEqual([{ id: 10, position_id: 4, title: 'A' }]);
			},
		);
	});

	test('clones filters and keeps a key lookup inside protected predicates', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [squadTable], async ([squads]) => {
			const secured = squads
				.withOptions({ where: { id: 2 } })
				.protectWhere()
				.where({ label: 'Alpha' });

			const alternative = secured.clone().orWhere({ label: 'Beta' });

			connection.queue([{ id: 2, label: 'Beta' }]);
			const lookup = alternative.findById(2);

			alternative.where({ label: 'Added after admission' });

			expect(await lookup).toEqual({ id: 2, label: 'Beta' });
			expect(connection.calls[0]?.params).toEqual([2, 2, 'Alpha', 'Beta']);
			expect(connection.calls[0]?.query).toContain('"squad"."id" = $1 AND (');

			connection.queue([{ id: 2, label: 'Alpha' }]);
			expect(await secured.findByIdOrThrow(2)).toEqual({ id: 2, label: 'Alpha' });
			expect(connection.calls[1]?.params).toEqual([2, 2, 'Alpha']);
		});
	});

	test('grouped counts apply explicit and protected predicates', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [squadTable], async ([squads]) => {
			const secured = squads
				.withOptions({ whereNodes: [{ kind: 'and', where: { id: 2 } }] })
				.protectWhere()
				.where({ label: 'Alpha' })
				.orWhere({ label: 'Beta' });

			connection.queue([{ value: 'Alpha', count: '1' }]);
			expect(await secured.countGroupedBy('label')).toEqual([{ value: 'Alpha', count: 1 }]);
			expect(connection.calls[0]?.params).toEqual([2, 'Alpha', 'Beta']);
			expect(connection.calls[0]?.query).toContain('"squad"."id" = $1 AND (');

			await expect(secured.limit(1).countGroupedBy('label')).rejects.toThrow(
				'Grouped counts do not support',
			);
			expect(connection.calls).toHaveLength(1);
		});
	});

	test('checks existence with one bounded query per call', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [squadTable], async ([squads]) => {
			const selected = squads.where({ label: 'Alpha' });

			connection.queue([{ id: 1, label: 'Alpha' }]);
			expect(await selected.exists()).toBe(true);
			expect(await selected.exists()).toBe(false);
			expect(connection.calls).toHaveLength(2);
			expect(connection.calls[0]?.query).toContain('LIMIT 1');
			expect(connection.calls[0]?.params).toEqual(['Alpha']);
		});
	});

	test('rejects a by-key write that would otherwise discard the query predicates', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [squadTable], async ([squads]) => {
			await expect(
				squads.where({ label: 'Alpha' }).updateById(2, { label: 'Beta' }),
			).rejects.toThrow('By-key writes and inserts require a fresh table query.');
			expect(connection.calls).toEqual([]);
		});
	});

	test('withTrashed and onlyTrashed pass soft-delete options to the row query', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [squadTable] as const, async ([squads]) => {
			connection.queue([]);
			await squads.clone().withTrashed().get();
			expect(connection.calls.at(-1)?.query).not.toContain('deleted_at');

			connection.queue([]);
			await squads.clone().onlyTrashed().get();
			expect(connection.calls.at(-1)?.query).not.toContain('deleted_at');
		});
	});
});
