import { expect, test } from 'bun:test';

import { tenantSchemaFailure } from '../../src/bootstrap/databaseProvisioning';

test('a tenant schema refusal names each relation and lets no catalog name reach a terminal', () => {
	const { message } = tenantSchemaFailure([
		{ name: '"a\u001b[2J\u009b\u2028\u202e"', reason: 'view without security_invoker' },
		{ name: 'notes', reason: 'table without forced row-level security' },
	]);

	expect(message).toBe(
		'PostgreSQL tenant schema validation failed: "a\\u001b[2J\\u009b\\u2028\\u202e" (view without security_invoker), notes (table without forced row-level security). See docs/workspaces.md.',
	);
});
