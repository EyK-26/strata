import { expect, test } from 'bun:test';

import { DB } from '@getstrata/core/database/model';

import { recordDatabaseQuery } from '../../../src/core/database/queryDiagnostics';

test('a bounded query trace keeps its first 1,024 shapes, ignores later shapes and never prints text', async () => {
	const probe = async (index: number) =>
		DB.detectNPlusOne(() => {
			for (let i = 0; i < 1025; i++) {
				recordDatabaseQuery(`SELECT ${i}`);
			}

			recordDatabaseQuery(`SELECT ${index}`);

			return 'done';
		}, 2);

	expect(await probe(1024)).toBe('done');
	await expect(probe(1023)).rejects.toThrow(
		'Potential N+1 query. A SELECT repeated at least 2 times. Check eager loading or use a set query.',
	);
});
