import { expect, test } from 'bun:test';

import {
	postgresOperationsRoleSql,
	resolveLocalOperationsRole,
} from '../../src/bootstrap/postgresOperationsRole';

test('local operations SQL rejects invalid database and role identifiers before SQL generation', () => {
	for (const invalid of ['', 'unsafe-name', 'a'.repeat(64), 'name;DROP ROLE shared']) {
		for (const field of ['database', 'role'] as const) {
			expect(() =>
				postgresOperationsRoleSql({
					database: 'owned',
					role: 'owned_operations',
					password: 'private-password',
					[field]: invalid,
				}),
			).toThrow('Invalid local operations database or role identifier.');
		}
	}

	for (const password of ['', ' ', '\t\n']) {
		expect(() =>
			postgresOperationsRoleSql({
				database: 'owned',
				role: 'owned_operations',
				password,
			}),
		).toThrow('A dedicated local operations password is required.');
	}
});

test('URL resolution rejects invalid decoded identifiers without repeating credentials', () => {
	for (const operationsUrl of [
		'postgres://unsafe-name:private-password@localhost/owned',
		'postgres://owned_operations:private-password@localhost/unsafe-name',
	]) {
		const database = new URL(operationsUrl).pathname;

		let failure: unknown;

		try {
			resolveLocalOperationsRole({
				runtimeUrl: `postgres://runtime:runtime-private@localhost${database}`,
				migrationUrl: `postgres://migration:migration-private@localhost${database}`,
				operationsUrl,
			});
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(TypeError);
		expect(String(failure)).not.toContain('private-password');
	}
});
