import { describe, expect, test } from 'bun:test';

import { belongsTo, hasMany, indexBelongsToRelation } from '@getstrata/core/database/relationships';
import { defineTable } from '@getstrata/core/database/table';

import type { DatabaseConnection } from '../../src/core/database/connectionContracts';
import { withTables } from '../helpers/boundTableHarness';

type Squad = {
	id: number;
	label: string;
};

type CrewMember = {
	id: number;
	name: string;
	squad_id: number;
};

const squadTable = defineTable<Squad, 'id'>({
	name: 'squad',
	primaryKey: 'id',
	columns: ['id', 'label'],
	defaultOrderBy: { column: 'id', direction: 'ASC' },
});

const crewTable = defineTable<CrewMember, 'id'>({
	name: 'crew_member',
	primaryKey: 'id',
	columns: ['id', 'name', 'squad_id'],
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

const crewBelongsToSquad = belongsTo<CrewMember, Squad, 'squad_id', 'id'>({
	name: 'squad',
	foreignKey: 'squad_id',
	ownerKey: 'id',
});

describe('belongsTo eager loading', () => {
	test('loads parent records for child rows', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewTable, squadTable] as const, async ([crew, squads]) => {
			const members: CrewMember[] = [
				{ id: 1, name: 'Ripley', squad_id: 10 },
				{ id: 2, name: 'Hicks', squad_id: 10 },
				{ id: 3, name: 'Bishop', squad_id: 20 },
			];

			connection.queue([
				{ id: 10, label: 'Alpha' },
				{ id: 20, label: 'Beta' },
			]);

			const withSquads = await crew
				.withBelongsTo('squad', crewBelongsToSquad, squads)
				.attachToRows(members);

			expect(withSquads[0]?.squad).toEqual({ id: 10, label: 'Alpha' });
			expect(withSquads[2]?.squad).toEqual({ id: 20, label: 'Beta' });
			expect(connection.calls[0]?.params).toEqual([10, 20]);
		});
	});

	test('indexes belongsTo relations by foreign key', () => {
		const members: CrewMember[] = [{ id: 1, name: 'Ripley', squad_id: 10 }];

		const squads: Squad[] = [{ id: 10, label: 'Alpha' }];

		const indexed = indexBelongsToRelation(members, squads, {
			type: 'belongsTo',
			name: 'squad',
			foreignKey: 'squad_id',
			ownerKey: 'id',
		});

		expect(indexed.get(10)).toEqual({ id: 10, label: 'Alpha' });
	});

	test('matches int4 owner keys to int8 foreign keys', () => {
		const members = [{ id: 1, name: 'Ripley', squad_id: 10n as unknown as number }];

		const squads = [{ id: 10, label: 'Alpha' }];

		const indexed = indexBelongsToRelation(members, squads, {
			type: 'belongsTo',
			name: 'squad',
			foreignKey: 'squad_id',
			ownerKey: 'id',
		});

		expect(indexed.get(10n as unknown as number)).toEqual({ id: 10, label: 'Alpha' });
	});
});

describe('hasMany eager loading', () => {
	test('preserves empty parent groups', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewTable, squadTable] as const, async ([crew]) => {
			const squads: Squad[] = [
				{ id: 10, label: 'Alpha' },
				{ id: 20, label: 'Beta' },
			];

			connection.queue([]);

			const grouped = await crew.loadHasManyForParents(squads, squadHasManyCrewMembers);

			expect(grouped.get(10)).toEqual([]);
			expect(grouped.get(20)).toEqual([]);
		});
	});

	test('matches int4 parent keys to int8 child foreign keys', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [crewTable, squadTable] as const, async ([crew]) => {
			const squads: Squad[] = [{ id: 10, label: 'Alpha' }];

			connection.queue([{ id: 1, name: 'Ripley', squad_id: 10n }]);

			const grouped = await crew.loadHasManyForParents(squads, squadHasManyCrewMembers);

			expect(grouped.get(10)).toEqual([
				{ id: 1, name: 'Ripley', squad_id: 10n as unknown as number },
			]);
		});
	});
});
