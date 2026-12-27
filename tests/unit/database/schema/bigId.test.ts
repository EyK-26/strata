import { expect, test } from 'bun:test';

import { Blueprint } from '#core/database/schema/blueprint';
import { compileBlueprint } from '#core/database/schema/grammars/compileStatements';

test('explicit bigId generates 64-bit primary keys on PostgreSQL', () => {
	const schema = new Blueprint('orders', 'create');

	const column = schema.bigId('order_id');

	expect(column.kind).toBe('bigId');
	expect(column.isPrimary).toBe(true);
	expect(column.autoIncrement).toBe(true);
	expect(compileBlueprint(schema)[0]).toContain('"order_id" BIGSERIAL PRIMARY KEY');
});
test('ordinary id and non-generated bigInteger retain their existing types', () => {
	const normal = new Blueprint('orders', 'create');

	normal.id();
	normal.bigInteger('parent_id');
	expect(compileBlueprint(normal)[0]).toContain('"id" SERIAL');
	expect(compileBlueprint(normal)[0]).toContain('"parent_id" BIGINT NOT NULL');
	const implicit = new Blueprint('orders', 'create');

	implicit.bigId();
	expect(implicit.columns[0]?.name).toBe('id');
});
