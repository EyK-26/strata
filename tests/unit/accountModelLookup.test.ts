import { expect, test } from 'bun:test';

import { DB } from '#core/database/model';
import { defineAccountModel } from '#core/database/modelAuthoring';

import { withBoundDatabase } from '../helpers/boundTableHarness';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

test('an address is looked up only where defineAuth named the account model', async () => {
	class Account extends defineAccountModel() {}

	const connection = {
		unsafe: async () => [],
		begin: async () => {
			throw new Error('No statement is expected.');
		},
	};

	const definition = {
		main: UNOPENED_POSTGRES,
		models: [Account],
	};

	await withBoundDatabase({ definition, connection }, async (database) => {
		await expect(DB.run(database, () => Account.findByEmail('a@example.test'))).rejects.toThrow(
			'findByEmail needs the account model that defineAuth of the application names.',
		);
	});
});
