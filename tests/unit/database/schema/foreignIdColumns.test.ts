import { expect, test } from 'bun:test';

import { Blueprint, compileBlueprint } from '@getstrata/core/database/schema';

test('json columns are required by default and compile to each driver native JSON storage', () => {
	const table = new Blueprint('posts', 'create');

	const meta = table.json('meta');

	expect(meta.kind).toBe('json');
	expect(meta.isNullable).toBe(false);
	expect(compileBlueprint('pgsql', table)[0]).toContain('"meta" JSONB NOT NULL');
	expect(compileBlueprint('mysql', table)[0]).toContain('`meta` JSON NOT NULL');
	expect(compileBlueprint('sqlite', table)[0]).toContain('"meta" TEXT NOT NULL');
});

test('constrained foreign ids infer the referenced table from the _id suffix', () => {
	const table = new Blueprint('posts', 'create');

	table.foreignId('author_id').constrained().cascadeOnDelete();
	table.foreignId('editor_id').nullable().constrained('users').nullOnDelete();

	const [statement] = compileBlueprint('pgsql', table);

	expect(statement).toContain(
		'"author_id" INTEGER NOT NULL REFERENCES "author"("id") ON DELETE CASCADE',
	);
	expect(statement).toContain(
		'"editor_id" INTEGER NULL REFERENCES "users"("id") ON DELETE SET NULL',
	);
});

test('constrained foreign ids without an _id suffix require an explicit table', () => {
	const table = new Blueprint('posts', 'create');

	expect(() => table.foreignId('author').constrained()).toThrow(
		'Cannot infer referenced table from column author',
	);
	expect(table.foreignId('owner').constrained('users').foreignKey).toEqual({
		referencesTable: 'users',
		referencesColumn: 'id',
	});
});

test('delete actions require a foreign key reference first', () => {
	const table = new Blueprint('posts', 'create');

	expect(() => table.foreignId('author_id').cascadeOnDelete()).toThrow(
		'Foreign key is not defined for column author_id',
	);
	expect(() => table.foreignId('editor_id').nullOnDelete()).toThrow(
		'Foreign key is not defined for column editor_id',
	);
});
