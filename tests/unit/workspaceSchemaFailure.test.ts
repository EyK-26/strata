import { expect, test } from 'bun:test';

import { workspaceSchemaFailure } from '../../src/bootstrap/databaseProvisioning';

test('a workspace schema refusal names each relation and lets no catalog name reach a terminal', () => {
	const { message } = workspaceSchemaFailure([
		{ name: '"a\u001b[2J\u009b\u2028\u202e"', reason: 'view without security_invoker' },
		{ name: 'notes', reason: 'table without forced row-level security' },
	]);

	expect(message).toBe(
		'PostgreSQL workspace schema validation failed: "a\\u001b[2J\\u009b\\u2028\\u202e" (view without security_invoker), notes (table without forced row-level security). See docs/workspaces.md.',
	);
});
