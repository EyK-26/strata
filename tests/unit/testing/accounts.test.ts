import { expect, test } from 'bun:test';

import { createTestAccounts } from '../../../src/bootstrap/testing/accounts';

test('an application without MFA has no users with it', async () => {
	const accounts = createTestAccounts({
		environment: {},
		invoke: () => Promise.reject(new Error('Nothing may reach the database.')),
		resolveWorkspace: async () => null,
		accounts: { schema: {} },
	} as never);

	await expect(accounts.user({ mfa: true })).rejects.toThrow('This application has no MFA.');
});
