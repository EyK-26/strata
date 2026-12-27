import { expect, test } from 'bun:test';

import { Blueprint } from '#core/database/schema/blueprint';
import { compileBlueprint } from '#core/database/schema/grammars/compileStatements';

test('pgsql: UUID ALTER uniqueness retains its existing SQL', () => {
	const table = new Blueprint('invoices', 'alter');

	table.uuid('external_id').nullable().unique();
	expect(compileBlueprint(table)).toEqual([
		'ALTER TABLE "invoices"\nADD COLUMN "external_id" UUID NULL UNIQUE',
	]);
});
