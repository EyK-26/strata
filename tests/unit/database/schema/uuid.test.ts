import { expect, test } from 'bun:test';

import { Blueprint } from '#core/database/schema/blueprint';
import { compileBlueprint } from '#core/database/schema/grammars/compileStatements';

test('UUID columns preserve the native PostgreSQL type', () => {
	const table = new Blueprint('documents', 'create');

	const id = table.uuid('id').primary();

	table.uuid('external_id').nullable().unique();
	expect(id.kind).toBe('uuid');
	expect(id.autoIncrement).toBe(false);
	expect(compileBlueprint(table)[0]).toContain('"id" UUID PRIMARY KEY');
	expect(compileBlueprint(table)[0]).toContain('"external_id" UUID NULL UNIQUE');
});

test('UUID alterations and explicit defaults follow ordinary column conventions', () => {
	const table = new Blueprint('documents', 'alter');

	table.uuid('correlation_id').nullable();
	table.uuid('owner_id').default('11111111-1111-4111-8111-111111111111');
	expect(compileBlueprint(table)).toEqual([
		'ALTER TABLE "documents"\nADD COLUMN "correlation_id" UUID NULL',
		'ALTER TABLE "documents"\nADD COLUMN "owner_id" UUID NOT NULL DEFAULT \'11111111-1111-4111-8111-111111111111\'',
	]);
});

for (const driver of ['pgsql'] as const) {
	test(`${driver}: UUID does not silently turn auto-increment into another key type`, () => {
		const table = new Blueprint('documents', 'create');

		table.uuid('id').autoIncrement = true;
		expect(() => compileBlueprint(table)).toThrow(/auto-increment.*UUID|UUID.*auto-increment/);
	});
}
