import { expect, test } from 'bun:test';

import {
	createRawPostgresPoolFromNative,
	type PostgresNativeRows,
} from '../../src/core/database/rawPostgres';

test('a settled statement no longer listens to its signal', async () => {
	let cancels = 0;

	const rows: PostgresNativeRows = [];

	const native = {
		unsafe: () =>
			Object.assign(Promise.resolve(rows), {
				cancel: () => {
					cancels++;
				},
			}),
		release() {},
		close() {},
	};

	const pool = createRawPostgresPoolFromNative({
		...native,
		reserve: async () => native,
	});

	const request = new AbortController();

	await pool.execute({ text: 'SELECT 1', params: [] }, { cancel: request.signal });
	request.abort();

	expect(cancels).toBe(0);
	await pool.close();
});
