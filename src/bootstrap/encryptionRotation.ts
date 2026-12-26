import {
	type FieldEncryptionKeyring,
	resolveFieldEncryptionKeyring,
} from '#core/crypto/fieldEncryption';
import { type EncryptedStore, encryptedStores } from '#core/database/encryptedStores';
import { op } from '#core/database/queryExpression';
import type { TransactionSession } from '#core/database/session';
import { postgresDialect } from '#core/database/sqlDialects';
import { defineTable, type TableDefinition } from '#core/database/table';
import { isTransactionConflict, runTransactionAttempts } from '#core/database/transactionAttempts';
import type { QueryWhere } from '#core/database/types';

import { type AccountCommandApp, commandInvocation } from './accountCommands';

/** What the selected columns hold: text, numbers and the keys they are paged by. */
type Row = Record<string, string | number | null>;

const BATCH_SIZE = 100;

/** How often a batch runs when PostgreSQL aborts it for a conflict with another transaction. */
const BATCH_ATTEMPTS = 5;

/** Failed rows named per column; the rest are counted. */
const LISTED_ROWS = 20;

/** Runs work in a transaction of the role that rotates. */
type Invoke = <T>(work: (session: TransactionSession) => Promise<T>) => Promise<T>;

interface EncryptionRotationOptions {
	/** The environment the boot resolves, with the application's defaults. */
	readonly environment: Readonly<Record<string, string | undefined>>;
	/** Boots the application in command mode. */
	readonly boot: () => Promise<AccountCommandApp>;
	readonly rls: boolean;
	readonly mfa: boolean;
	readonly webhooks: boolean;
}

/** Why a value or a column was not rotated. The messages are fixed: they never carry a value. */
class RotationFailure extends Error {}

interface ColumnFailures {
	/** Why the column as a whole failed. */
	reason?: string;
	/** Reasons by row id. */
	readonly rows: Map<string, string>;
	/** Failed rows that are only counted. */
	more: number;
}

/** Collects what failed, per column, so one failure does not stop the rest. */
function rotationReport() {
	const columns = new Map<string, ColumnFailures>();

	let cause: unknown;

	function failuresOf(column: string): ColumnFailures {
		const failures = columns.get(column) ?? { rows: new Map<string, string>(), more: 0 };

		columns.set(column, failures);

		return failures;
	}

	function reasonOf(error: unknown): string {
		// The first database or keyring error, for operator logs.
		cause ??= error instanceof RotationFailure ? error.cause : error;

		return error instanceof RotationFailure ? error.message : 'could not be read or written';
	}

	return {
		addColumn(column: string, error: unknown) {
			failuresOf(column).reason = reasonOf(error);
		},
		addRow(column: string, id: string, error: unknown) {
			failuresOf(column).rows.set(id, reasonOf(error));
		},
		/** Rows found after the pass: `total` of them, of which `ids` are the first. */
		addStale(column: string, ids: readonly string[], total: number) {
			const failures = failuresOf(column);

			for (const id of ids) {
				failures.rows.set(id, 'is not under the active key');
			}

			failures.more += total - ids.length;
		},
		rowsOf(column: string): string[] {
			return [...(columns.get(column)?.rows.keys() ?? [])];
		},
		assertEmpty() {
			const lines = [...columns].flatMap(([column, { reason, rows, more }]) => {
				const unlisted = more + Math.max(0, rows.size - LISTED_ROWS);

				return [
					...(reason === undefined ? [] : [`  ${column}: ${reason}`]),
					...[...rows].slice(0, LISTED_ROWS).map(([id, why]) => `  ${column} row ${id}: ${why}`),
					...(unlisted === 0 ? [] : [`  ${column}: and ${unlisted} more`]),
				];
			});

			if (lines.length > 0) {
				throw new Error(
					`Encryption rotation failed for:\n${lines.join('\n')}\nResolve these and run bun strata encryption:rotate again.`,
					{ cause },
				);
			}
		},
	};
}

/** The new stored values of one row, or nothing when it is current. */
function resealed(
	store: EncryptedStore,
	row: Row,
	keyring: FieldEncryptionKeyring,
): Row | undefined {
	const value = row[store.column];

	const stored = store.lookup === undefined ? undefined : row[store.lookup];

	if (value === null) {
		if (store.lookup !== undefined && stored !== null) {
			throw new RotationFailure('has a lookup but no value');
		}

		return undefined;
	}

	// An address can begin like the envelope, but it holds an "@".
	const sealed = typeof value === 'string' && value.startsWith('enc:') && !value.includes('@');

	if (typeof value !== 'string' || (!sealed && !store.plaintext)) {
		throw new RotationFailure('is not encrypted');
	}

	const purpose = store.purpose(row);

	let plain = value;

	if (sealed) {
		try {
			plain = keyring.decrypt(value, purpose);
		} catch (error) {
			throw new RotationFailure('cannot be decrypted with the keyring', { cause: error });
		}
	}

	const normalized = store.normalize ? store.normalize(plain) : plain;

	const changes: Row = {};

	if (!value.startsWith(`enc:v2:${keyring.activeKeyId}:`)) {
		changes[store.column] = keyring.encrypt(normalized, purpose);
	}

	if (store.lookup !== undefined) {
		const expected = keyring.lookup(normalized, purpose);

		// A lookup added to a column has no value yet; a plaintext row may hold the value itself.
		const accepted: unknown[] = sealed ? [null, expected] : [null, normalized, expected];

		if (!accepted.includes(stored)) {
			throw new RotationFailure(
				'has a lookup that does not match its value: was lookupKey changed?',
			);
		}

		if (stored !== expected) {
			changes[store.lookup] = expected;
		}
	}

	return Object.keys(changes).length > 0 ? changes : undefined;
}

/** Rewrites one locked row. Returns whether it changed. */
async function rotateRow(
	session: TransactionSession,
	table: TableDefinition<Row, string>,
	store: EncryptedStore,
	row: Row,
	keyring: FieldEncryptionKeyring,
): Promise<boolean> {
	const changes = resealed(store, row, keyring);

	if (!changes) {
		return false;
	}

	const where: QueryWhere<Row> = { [store.primaryKey]: row[store.primaryKey] ?? null };

	const updated = await session.table(table).withOptions({ where }).update(changes);

	if (updated !== 1) {
		throw new RotationFailure('was not updated');
	}

	return true;
}

/**
 * The rotation pages by the key column and updates by it, so one value has to name one row.
 */
async function assertUniqueKey(invoke: Invoke, store: EncryptedStore): Promise<void> {
	const [found] = await invoke((transaction) =>
		transaction.execute<{ usable: boolean }>({
			// A missing table passes here and fails when it is read.
			text: `SELECT to_regclass($1) IS NULL OR EXISTS (
				SELECT 1 FROM pg_index i
				JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
				WHERE i.indrelid = to_regclass($1) AND a.attname = $2
					AND i.indisunique AND i.indisvalid AND i.indnkeyatts = 1 AND i.indpred IS NULL
			) AS usable`,
			params: [postgresDialect.quoteIdentifier(store.table), store.primaryKey],
		}),
	);

	if (!found?.usable) {
		throw new RotationFailure(
			`the key column ${store.primaryKey} needs a single-column unique, non-partial index`,
		);
	}
}

/**
 * One batch in primary key order, holding row locks so that a live writer waits for it. Each
 * row has a savepoint of its own. The result describes this attempt only.
 */
async function rotateBatch(
	transaction: TransactionSession,
	table: TableDefinition<Row, string>,
	store: EncryptedStore,
	keyring: FieldEncryptionKeyring,
	after: string | number | undefined,
) {
	const where: QueryWhere<Row> =
		after === undefined ? {} : { [store.primaryKey]: op({ gt: after }) };

	const rows = await transaction
		.table(table)
		.withOptions({ where })
		.orderBy({ column: store.primaryKey, direction: 'ASC' })
		.limit(BATCH_SIZE)
		.lockForUpdate()
		.get();

	let changed = 0;

	const failures: [id: string, error: unknown][] = [];

	for (const row of rows) {
		try {
			const rewritten = await transaction.transaction((savepoint) =>
				rotateRow(savepoint, table, store, row, keyring),
			);

			changed += rewritten ? 1 : 0;
		} catch (error) {
			// The whole batch runs again.
			if (isTransactionConflict(error)) {
				throw error;
			}

			failures.push([String(row[store.primaryKey]), error]);
		}
	}

	const next =
		rows.length === BATCH_SIZE ? (rows.at(-1)?.[store.primaryKey] ?? undefined) : undefined;

	return { changed, failures, next };
}

async function rotateStore(
	invoke: Invoke,
	store: EncryptedStore,
	keyring: FieldEncryptionKeyring,
	report: ReturnType<typeof rotationReport>,
): Promise<number> {
	const table = defineTable<Row, string>({
		name: store.table,
		primaryKey: store.primaryKey,
		columns: [
			store.primaryKey,
			store.column,
			...(store.lookup === undefined ? [] : [store.lookup]),
			...store.context,
		],
		// The stored form, which the rotation reads and writes.
		cipher: null,
	});

	let changed = 0;

	let after: string | number | undefined;

	do {
		const batch = await runTransactionAttempts(
			() => invoke((transaction) => rotateBatch(transaction, table, store, keyring, after)),
			BATCH_ATTEMPTS,
		);

		for (const [id, error] of batch.failures) {
			report.addRow(`${store.table}.${store.column}`, id, error);
		}

		changed += batch.changed;
		after = batch.next;
	} while (after !== undefined);

	return changed;
}

/** Reports the values that are still not under the active key, such as later stale writes. */
async function reportStale(
	invoke: Invoke,
	store: EncryptedStore,
	keyring: FieldEncryptionKeyring,
	report: ReturnType<typeof rotationReport>,
): Promise<void> {
	const name = `${store.table}.${store.column}`;

	const table = postgresDialect.quoteIdentifier(store.table);

	const column = `t.${postgresDialect.quoteIdentifier(store.column)}`;

	const key = `t.${postgresDialect.quoteIdentifier(store.primaryKey)}`;

	const rows = await invoke((transaction) =>
		transaction.execute<{ total: number; id: string }>({
			text: `SELECT count(*) OVER ()::int AS total, ${key}::text AS id FROM ${table} AS t
				WHERE ${column} IS NOT NULL AND NOT starts_with(${column}::text, $1)
					AND ${key}::text NOT IN (SELECT jsonb_array_elements_text($2::text::jsonb))
				ORDER BY ${key} LIMIT ${LISTED_ROWS}`,
			params: [`enc:v2:${keyring.activeKeyId}:`, JSON.stringify(report.rowsOf(name))],
		}),
	);

	if (rows[0]) {
		report.addStale(
			name,
			rows.map(({ id }) => id),
			rows[0].total,
		);
	}
}

/**
 * Re-encrypt everything the keyring encrypts under its active key, encrypting declared columns
 * that are still plaintext, and check that each column is under it. Deploy the keyring to
 * every process first. Returns the number of rewritten values, or undefined when the
 * application encrypts nothing, and throws after visiting everything when any value failed.
 */
async function rotateEncryption({
	environment,
	boot,
	rls,
	mfa,
	webhooks,
}: EncryptionRotationOptions): Promise<number | undefined> {
	const configured = resolveFieldEncryptionKeyring(environment);

	const app = await boot();

	try {
		const invoke = commandInvocation(app, rls, 'encryption rotation');

		const context = {
			kind: 'command',
			actor: { kind: 'system', policy: 'cli.encryption-rotation' },
		} as const;

		const stores = await invoke(context, ({ database }) =>
			encryptedStores(database, { mfa, webhooks, rls }),
		);

		if (stores.length === 0) {
			return undefined;
		}

		if (!configured) {
			throw new Error('encryption:rotate needs KMS_ENCRYPTION_KEYRING.');
		}

		const report = rotationReport();

		const transact: Invoke = (work) =>
			invoke(context, ({ database }) => database.transaction(work));

		let changed = 0;

		for (const store of stores) {
			try {
				await assertUniqueKey(transact, store);
				changed += await rotateStore(transact, store, configured.keyring, report);
				await reportStale(transact, store, configured.keyring, report);
			} catch (error) {
				report.addColumn(`${store.table}.${store.column}`, error);
			}
		}

		report.assertEmpty();

		return changed;
	} finally {
		await app.context.dispose();
	}
}

export { rotateEncryption };
