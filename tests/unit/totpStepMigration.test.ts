import { expect, test } from 'bun:test';

import migration from '../../src/db/migrations/0040_add_user_mfa_totp_step';

test('TOTP migration adds a nullable counter and reverses it', async () => {
	const statements: string[] = [];

	const database = {
		async unsafe<T>(query: string): Promise<T[]> {
			statements.push(query);

			return [];
		},
	};

	await migration.up(database);
	expect(statements.join('\n')).toContain('mfa_last_totp_step');
	expect(statements.join('\n').toUpperCase()).toContain('BIGINT');
	expect(statements.join('\n').toUpperCase()).not.toContain('NOT NULL');
	statements.length = 0;
	await migration.down(database);
	expect(statements.join('\n').toUpperCase()).toContain('DROP COLUMN');
	expect(statements.join('\n')).toContain('mfa_last_totp_step');
});
