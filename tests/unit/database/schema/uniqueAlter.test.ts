import { expect, test } from 'bun:test';

import { Blueprint, compileBlueprint } from '#core/database/schema/index';

test('pgsql: UUID ALTER uniqueness retains its existing SQL', () => {
	const table = new Blueprint('invoices', 'alter');

	table.uuid('external_id').nullable().unique();
	expect(compileBlueprint(table)).toEqual([
		'ALTER TABLE "invoices"\nADD COLUMN IF NOT EXISTS "external_id" UUID NULL UNIQUE',
	]);
});
