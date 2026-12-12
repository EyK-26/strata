import { expect, test } from 'bun:test';

import { nativeTransaction } from '../../src/core/database/nativeTransactions';
import { assertBusinessTransactionSql } from '../../src/core/database/transactionSql';

test('unconfirmed disposal cannot turn failed rollback into known rollback', async () => {
	const lost = new Error('connection lost');

	let aborts = 0;

	const transaction = nativeTransaction({
		async execute() {
			throw lost;
		},
		async control(sql) {
			if (sql === 'BEGIN') {
				return { command: 'BEGIN' };
			}
			throw lost;
		},
		async abort() {
			aborts++;
			throw new Error('physical close unconfirmed');
		},
	});

	const outcome = await transaction.begin(async () => {
		throw lost;
	});

	expect(aborts).toBe(1);
	expect(outcome.data).toBe('unknown');
});

test('SQL control recognition handles statement boundaries and both string escape modes', () => {
	for (const sql of [
		'SELECT 1; -- hidden control\n COMMIT',
		'-- carriage return\rCOMMIT',
		'SELECT $$COMMIT;$$; ABORT',
		'SELECT $tag$ROLLBACK;$tag$; END',
		"/* first /* second */ end */ PREPARE TRANSACTION 'durable'",
		"SET SESSION transaction_isolation = 'read committed'",
		'SET transaction_read_only = off',
		'RESET transaction_isolation',
	]) {
		expect(() => assertBusinessTransactionSql(sql)).toThrow('Raw transaction control');
	}

	for (const sql of [
		'SELECT "COMMIT", "doubled""quote", \'END;\' FROM "ROLLBACK"',
		'SELECT $$COMMIT; ROLLBACK;$$, $tag$BEGIN; END;$tag$',
		'SELECT E\'escaped\\\\quote; COMMIT\'',
		'SELECT 1 /* nested /* COMMIT; */ ROLLBACK; */ -- END;',
		'PREPARE named_query AS SELECT 1',
	]) {
		expect(() => assertBusinessTransactionSql(sql)).not.toThrow();
	}
});
