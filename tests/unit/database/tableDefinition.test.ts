import { expect, test } from 'bun:test';

import { defineTable, type TableDefinition } from '#core/database/table';

const valid = { name: 'counters', primaryKey: 'id', columns: ['id', 'hits'] };

const refused = (definition: unknown) =>
	expect(() => defineTable(definition as TableDefinition<Record<string, unknown>, string>));

test('a table definition that is not a plain record of values is refused', () => {
	refused(null).toThrow('Invalid database definition.');
	refused([valid]).toThrow('Invalid database definition.');
	refused(Object.assign(new (class Table {})(), valid)).toThrow('Metadata must be a plain record.');
	refused({ ...valid, [Symbol('extra')]: true }).toThrow('Invalid database definition field.');
	refused({
		...valid,
		get name() {
			return 'counters';
		},
	}).toThrow('Database metadata accessors are unsupported.');
});

test('table columns are a complete list that holds the primary key', () => {
	refused({ ...valid, columns: 'id' }).toThrow('Metadata requires an array.');
	// biome-ignore lint/suspicious/noSparseArray: a hole is the input under test.
	refused({ ...valid, columns: ['id', , 'hits'] }).toThrow(
		'Metadata array accessors and holes are unsupported.',
	);
	refused({ ...valid, columns: ['id', 1] }).toThrow('Invalid table columns.');
	refused({ ...valid, columns: ['hits'] }).toThrow('Invalid table columns.');
	refused({ ...valid, name: ' ' }).toThrow('Definition name must be nonempty.');
	refused({ ...valid, notNull: ['nope'] }).toThrow(
		'A notNull column must be one of the table columns.',
	);
});
