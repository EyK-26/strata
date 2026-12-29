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
		"SELECT E'escaped\\\\quote; COMMIT'",
		'SELECT 1 /* nested /* COMMIT; */ ROLLBACK; */ -- END;',
		'PREPARE named_query AS SELECT 1',
	]) {
		expect(() => assertBusinessTransactionSql(sql)).not.toThrow();
	}
});

test('control is found after a query, whatever stands before the semicolon', () => {
	for (const sql of [
		'SELECT 1; COMMIT',
		'SELECT 1\n; COMMIT',
		'select 1;rollback',
		'Insert INTO t VALUES (1); commit',
		'UPDATE t SET a = 1; END',
		'delete from t; Abort',
		'WITH x AS (SELECT 1) SELECT * FROM x; SAVEPOINT s',
		"SELECT ';'; COMMIT",
		'SELECT 1 -- ;\n; COMMIT',
		'SELECT 1 /* ; */; COMMIT',
		"SELECT '\\'; COMMIT; --'",
		' \t\r\nSELECT 1; COMMIT',
		'\uFEFFSELECT 1; COMMIT',
	]) {
		expect(() => assertBusinessTransactionSql(sql)).toThrow('Raw transaction control');
	}
});

test('control is found behind a comment, white space, a byte order mark or in any case', () => {
	for (const sql of [
		'-- SELECT\nCOMMIT',
		'COMMIT\nSELECT 1',
		'/* SELECT 1 */ rollback',
		' \t\r\n commit',
		'\uFEFFCOMMIT',
		'\uFEFF begin',
		'Start Transaction',
		'release savepoint s',
		'set transaction read only',
	]) {
		expect(() => assertBusinessTransactionSql(sql)).toThrow('Raw transaction control');
	}
});

test('one query without a semicolon is accepted, whatever words it holds', () => {
	for (const sql of [
		'SELECT commit, rollback FROM savepoint',
		"insert into t values ('COMMIT')",
		'UPDATE t SET end = 1',
		'  DELETE FROM t WHERE state = $1',
		'\n\tWITH x AS (SELECT 1) SELECT * FROM x',
		'SELECT 1;',
	]) {
		expect(() => assertBusinessTransactionSql(sql)).not.toThrow();
	}
});
