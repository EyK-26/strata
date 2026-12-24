import { describe, expect, test } from 'bun:test';

import type { SqlStatement } from '@getstrata/core/database/driverPorts';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';

import { transactionOpenedWith } from '../../src/core/database/transactionOpening';
import { withBoundDatabase } from '../helpers/boundTableHarness';

const url = process.env.APP_DATABASE_URL ?? '';

const setting: SqlStatement = {
	text: "SELECT set_config('app.tenant_id', $1, true)",
	params: ['7'],
};

// Fails when executed, after PostgreSQL accepted the BEGIN sent with it.
const failing: SqlStatement = {
	text: "SELECT set_config('app.tenant_id', ($1::int)::text, true)",
	params: ['seven'],
};

/** One connection, so every transaction here reuses the one before it. */
async function onOneConnection(work: (database: DatabaseSession) => Promise<void>) {
	await withBoundDatabase(
		{ definition: { default: 'main', connections: { main: { url, max: 1 } } } },
		(_root, invoke) =>
			invoke((database) => work(database), {
				kind: 'command',
				actor: { kind: 'system', policy: 'integration.transaction-opening' },
			}),
	);
}

async function read(tx: DatabaseSession | TransactionSession) {
	const [row] = await tx.execute<{ tenant: string | null; transaction: string | null }>({
		text: `SELECT current_setting('app.tenant_id', true) AS tenant,
      pg_current_xact_id_if_assigned()::text AS transaction`,
		params: [],
	});

	return row;
}

function rejection(work: Promise<unknown>): Promise<Error> {
	return work.then(
		() => {
			throw new Error('Expected a rejection.');
		},
		(error) => error as Error,
	);
}

describe('a transaction opened with its first statement', () => {
	test('applies it inside the transaction and not after it, on every reuse', () =>
		onOneConnection(async (database) => {
			for (let round = 0; round < 3; round++) {
				const inside = await transactionOpenedWith(database, setting, read);

				expect(inside?.tenant).toBe('7');
				expect((await read(database))?.tenant ?? '').toBe('');
			}
		}));

	test('rolls it back with the work', () =>
		onOneConnection(async (database) => {
			const failure = new Error('work failed');

			await expect(
				transactionOpenedWith(database, setting, () => {
					throw failure;
				}),
			).rejects.toBe(failure);
			expect((await read(database))?.tenant ?? '').toBe('');
		}));

	test('fails like a first statement the callback executes, and never runs the work', () =>
		onOneConnection(async (database) => {
			const expected = await rejection(
				database.transaction((tx) => tx.execute(failing).then(() => {})),
			);

			let ran = false;

			const actual = await rejection(
				transactionOpenedWith(database, failing, () => {
					ran = true;
				}),
			);

			expect(ran).toBe(false);
			expect(actual.constructor).toBe(expected.constructor);
			expect(actual.message).toBe(expected.message);
			const next = await transactionOpenedWith(database, setting, read);

			expect(next?.tenant).toBe('7');
		}));

	test('refuses transaction control before anything is sent', () =>
		onOneConnection(async (database) => {
			await expect(
				transactionOpenedWith(database, { text: 'COMMIT', params: [] }, () => {}),
			).rejects.toThrow(/transaction/i);
			expect((await read(database))?.tenant ?? '').toBe('');
		}));
});
