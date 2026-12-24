import { expect, test } from 'bun:test';

import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';

import { nativeTransaction } from '../../src/core/database/nativeTransactions';
import { sendBehindBegin } from '../../src/core/database/postgresNative';
import { transactionOpenedWith } from '../../src/core/database/transactionOpening';

const statement = { text: 'SELECT set_config($1, $2, true)', params: ['app.tenant_id', '7'] };

function protocol(begun: Promise<{ command: string }>, opened: Promise<readonly unknown[]>) {
	const sent: string[] = [];

	const transactions = nativeTransaction({
		execute: async <Row>(input: { text: string }) => {
			sent.push(input.text);

			return [] as Row[];
		},
		control: async (sql) => {
			sent.push(sql);

			return { command: sql };
		},
		beginWith(sql, opening) {
			sent.push(sql, opening.text);

			return { begun, opened };
		},
	});

	return { sent, transactions };
}

test('a failed BEGIN never runs the work and settles the statement sent with it first', async () => {
	const reply = Promise.withResolvers<readonly unknown[]>();

	const { transactions } = protocol(Promise.reject(new Error('BEGIN failed')), reply.promise);

	let ran = false;

	let ended = false;

	const terminal = transactions
		.begin(
			async () => {
				ran = true;

				return { finish: 'commit' as const, result: undefined };
			},
			undefined,
			statement,
		)
		.finally(() => {
			ended = true;
		});

	await Bun.sleep(0);
	// The pin may not be released while a reply is outstanding.
	expect(ended).toBe(false);
	reply.reject(new Error('current transaction is aborted'));
	const outcome = await terminal;

	expect(ran).toBe(false);
	expect(outcome.data).not.toBe('committed');
});

test('a callback that never reads a failed opening statement leaves no unhandled rejection', async () => {
	const { sent, transactions } = protocol(
		Promise.resolve({ command: 'BEGIN' }),
		Promise.reject(new Error('set_config failed')),
	);

	const outcome = await transactions.begin(
		async () => ({ finish: 'rollback' as const, result: undefined }),
		undefined,
		statement,
	);

	await Bun.sleep(0);
	expect(outcome.data).toBe('rolled-back');
	expect(sent).toEqual(['BEGIN', statement.text, 'ROLLBACK']);
});

test('a session without the shared round trip runs the statement first in its transaction', async () => {
	const sent: unknown[] = [];

	const tx = {
		execute: async (input: unknown) => {
			sent.push(input);

			return [];
		},
	} as unknown as TransactionSession;

	const session = {
		transaction: async (work: (selected: TransactionSession) => unknown) => work(tx),
	} as unknown as DatabaseSession;

	const value = await transactionOpenedWith(session, statement, () => {
		sent.push('work');

		return 7;
	});

	expect(value).toBe(7);
	expect(sent).toEqual([statement, 'work']);
});

test('nothing is sent ahead on a connection that cannot pipeline', () => {
	expect(sendBehindBegin({}, 'BEGIN', statement)).toBeUndefined();
});

test('a control statement is refused before anything is sent', async () => {
	const { sent, transactions } = protocol(
		Promise.resolve({ command: 'BEGIN' }),
		Promise.resolve([]),
	);

	const outcome = await transactions.begin(
		async () => ({ finish: 'commit' as const, result: undefined }),
		undefined,
		{ text: 'COMMIT', params: ['x'] },
	);

	expect(sent).toEqual([]);
	expect(outcome.data).toBe('not-started');
});
