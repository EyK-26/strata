/** `encryption:rotate` on PostgreSQL: every encrypted column, live writers and failures. */
import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { SQL } from 'bun';

import type { ExecutionPersistence } from '#core/contracts/persistence';
import {
	createFieldEncryptionKeyring,
	MFA_PURPOSE,
	resolveFieldEncryptionKeyring,
	webhookPurpose,
} from '#core/crypto/fieldEncryption';
import { createDatabaseBindings } from '#core/database/bindings';
import { defineModel, encrypted, field } from '#core/database/modelAuthoring';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';

import type { AccountCommandApp } from '../../src/bootstrap/accountCommands';
import { assertStoredEmailForm } from '../../src/bootstrap/application/storedEmailForm';
import { rotateEncryption } from '../../src/bootstrap/encryptionRotation';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createPostgresWireCounter } from '../helpers/postgresWireCounter';

const keys = { old: '11'.repeat(32), new: '22'.repeat(32) };

const lookupKey = '33'.repeat(32);

function environment(activeKeyId: 'old' | 'new') {
	return {
		KMS_ENCRYPTION_KEYRING: JSON.stringify({
			version: 2,
			activeKeyId,
			encryptionKeys: keys,
			lookupKey,
		}),
	};
}

const old = createFieldEncryptionKeyring({
	activeKeyId: 'old',
	encryptionKeys: { old: Buffer.from(keys.old, 'hex') },
	lookupKey: Buffer.from(lookupKey, 'hex'),
});

/** Holds the new key only, as a deployment does after the old key is removed. */
const current = createFieldEncryptionKeyring({
	activeKeyId: 'new',
	encryptionKeys: { new: Buffer.from(keys.new, 'hex') },
	lookupKey: Buffer.from(lookupKey, 'hex'),
});

class Customer extends defineModel({
	table: 'customers',
	fields: {
		id: field.number(),
		passport: encrypted({ lookup: 'passport_lookup' }).nullable(),
	},
}) {}

/** A `bigint` key. */
class Parcel extends defineModel({
	table: 'parcels',
	fields: { id: field.number(), address: encrypted() },
}) {}

/** A `uuid` key. */
class Note extends defineModel({
	table: 'notes',
	fields: { id: field.string(), body: encrypted() },
}) {}

/** A key that is unique within a workspace only. */
class Ticket extends defineModel({
	table: 'tickets',
	fields: { id: field.number(), body: encrypted() },
}) {}

type Models = NonNullable<Parameters<typeof createDatabaseBindings>[0]['models']>;

interface Rotation {
	readonly models?: Models;
	readonly mfa?: boolean;
	readonly webhooks?: boolean;
	readonly rls?: boolean;
	readonly given?: Readonly<Record<string, string>>;
	/** Connect as this role instead of the administrator. */
	readonly url?: string;
}

async function withDatabase(
	work: (
		sql: SQL,
		rotate: (options?: Rotation) => Promise<number | undefined>,
		url: string,
	) => Promise<void>,
) {
	await withIsolatedPostgres(async (database) => {
		const sql = new SQL(database.url);

		async function rotate({
			models = [Customer, Parcel, Note],
			mfa = false,
			webhooks = false,
			rls = false,
			given = environment('new'),
			url = database.url,
		}: Rotation = {}) {
			const app = createApplication({
				providers: [],
				services: createDatabaseBindings({
					models,
					main: { ...isolatedConnection(database), url },
					fieldKeys: () => resolveFieldEncryptionKeyring(environment('new'))?.keyring,
				}),
			});

			const invoke: AccountCommandApp['invoke'] = (context, run) =>
				app.run(context, (scope) =>
					run({ database: scope.resolve(DATABASE_SESSION_TOKEN) } as ExecutionPersistence),
				);

			return await rotateEncryption({
				environment: given,
				workspaces: rls,
				mfa,
				webhooks,
				boot: async (): Promise<AccountCommandApp> => {
					await app.start();

					return {
						invoke,
						operations: invoke,
						context: {
							async dispose() {
								await app.stop();
							},
						},
					};
				},
			});
		}

		try {
			await sql.unsafe(
				'CREATE TABLE customers (id SERIAL PRIMARY KEY, passport TEXT, passport_lookup TEXT UNIQUE)',
			);
			await sql.unsafe('CREATE TABLE parcels (id BIGSERIAL PRIMARY KEY, address TEXT NOT NULL)');
			await sql.unsafe(
				'CREATE TABLE notes (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), body TEXT NOT NULL)',
			);
			await work(sql, rotate, database.url);
		} finally {
			await sql.close();
		}
	}, 'rotation');
}

async function addCustomer(sql: SQL, passport: string) {
	await sql`INSERT INTO customers (passport, passport_lookup)
		VALUES (${old.encrypt(passport, 'customers.passport')}, ${old.lookup(passport, 'customers.passport')})`;
}

test('every key type is rotated in batches, and a rerun rewrites nothing', async () => {
	await withDatabase(async (sql, rotate) => {
		// More than one batch for each kind of key.
		for (let index = 0; index < 101; index++) {
			await addCustomer(sql, `P-${index}`);
			await sql`INSERT INTO parcels (address) VALUES (${old.encrypt(`Street ${index}`, 'parcels.address')})`;
			await sql`INSERT INTO notes (body) VALUES (${old.encrypt(`Note ${index}`, 'notes.body')})`;
		}

		await sql`INSERT INTO customers (passport) VALUES (NULL)`;
		await sql`INSERT INTO customers (passport) VALUES (${'  plain  '})`;

		expect(await rotate()).toBe(304);
		expect(await rotate()).toBe(0);

		for (const [table, column] of [
			['customers', 'passport'],
			['parcels', 'address'],
			['notes', 'body'],
		] as const) {
			const rows: { value: string | null }[] = await sql.unsafe(
				`SELECT ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`,
			);

			for (const { value } of rows) {
				current.decrypt(String(value), `${table}.${column}`);
			}
		}

		const [plain] =
			await sql`SELECT passport, passport_lookup FROM customers ORDER BY id DESC LIMIT 1`;

		expect(current.decrypt(plain.passport, 'customers.passport')).toBe('  plain  ');
		expect(plain.passport_lookup).toBe(current.lookup('  plain  ', 'customers.passport'));
	});
});

test('MFA secrets and webhook signing secrets move to the new key with the columns', async () => {
	await withDatabase(async (sql, rotate) => {
		await sql.unsafe('CREATE TABLE users (id SERIAL PRIMARY KEY, mfa_secret TEXT)');
		await sql.unsafe(
			'CREATE TABLE webhooks (id SERIAL PRIMARY KEY, workspace_id INTEGER NOT NULL, secret TEXT)',
		);
		await sql`INSERT INTO users (mfa_secret) VALUES (${old.encrypt('JBSWY3DP', MFA_PURPOSE)}), (NULL)`;
		await sql`INSERT INTO webhooks (workspace_id, secret) VALUES
			(7, ${old.encrypt('signing-7', webhookPurpose(7))}),
			(8, ${old.encrypt('signing-8', webhookPurpose(8))}),
			(8, NULL)`;

		expect(await rotate({ models: [], mfa: true, webhooks: true, rls: true })).toBe(3);

		const [user] = await sql`SELECT mfa_secret FROM users ORDER BY id`;

		expect(current.decrypt(user.mfa_secret, MFA_PURPOSE)).toBe('JBSWY3DP');

		const hooks = await sql`SELECT workspace_id, secret FROM webhooks ORDER BY id`;

		expect(current.decrypt(hooks[0].secret, webhookPurpose(7))).toBe('signing-7');
		expect(current.decrypt(hooks[1].secret, webhookPurpose(8))).toBe('signing-8');
		expect(hooks[2].secret).toBeNull();
	});
});

test('an application with nothing encrypted needs nothing, and one with something a keyring', async () => {
	await withDatabase(async (_sql, rotate) => {
		expect(await rotate({ models: [], given: {} })).toBeUndefined();
		await expect(rotate({ given: {} })).rejects.toThrow(
			'encryption:rotate needs KMS_ENCRYPTION_KEYRING.',
		);
	});
});

test('a row a writer holds is waited for, and the written value is what gets rotated', async () => {
	await withDatabase(async (sql, rotate) => {
		await addCustomer(sql, 'P-1');
		await addCustomer(sql, 'P-2');

		const writer = await sql.reserve();

		let rotation: Promise<number | undefined> | undefined;

		try {
			await writer.unsafe('BEGIN');
			await writer`UPDATE customers SET passport = ${old.encrypt('P-9', 'customers.passport')},
				passport_lookup = ${old.lookup('P-9', 'customers.passport')} WHERE id = 1`;
			rotation = rotate();

			const settled = rotation.then(
				() => true,
				() => true,
			);

			// Until the rotation waits for the writer's row lock, or ends without waiting.
			for (;;) {
				const [{ waiting }] = await sql`SELECT count(*)::int AS waiting FROM pg_stat_activity
					WHERE datname = current_database() AND wait_event_type = 'Lock'`;

				if (waiting > 0 || (await Promise.race([settled, Bun.sleep(10).then(() => false)]))) {
					break;
				}
			}

			await writer.unsafe('COMMIT');
		} finally {
			writer.release();
		}

		expect(await rotation).toBe(2);

		const rows = await sql`SELECT passport FROM customers ORDER BY id`;

		expect(
			rows.map((row: { passport: string }) => current.decrypt(row.passport, 'customers.passport')),
		).toEqual(['P-9', 'P-2']);
	});
});

test('only a row that is rewritten costs statements of its own', async () => {
	await withDatabase(async (sql, rotate, url) => {
		for (let index = 0; index < 3; index++) {
			await sql`INSERT INTO notes (body) VALUES (${current.encrypt('kept', 'notes.body')})`;
		}

		await sql`INSERT INTO notes (body) VALUES (${old.encrypt('moved', 'notes.body')})`;
		const wire = createPostgresWireCounter(url, 0);

		const savepoints = async () => {
			const { result, statements } = await wire.record(() =>
				rotate({ models: [Note], url: wire.url }),
			);

			return [result, statements.filter((text) => text.startsWith('SAVEPOINT')).length];
		};

		try {
			expect(await savepoints()).toEqual([1, 1]);
			expect(await savepoints()).toEqual([0, 0]);
		} finally {
			wire.stop();
		}
	});
});

async function failureOf(rotation: Promise<unknown>): Promise<Error> {
	try {
		await rotation;
	} catch (error) {
		if (error instanceof Error) {
			return error;
		}
	}

	throw new Error('The rotation did not fail.');
}

test('a bad row or table is reported without its value, and everything else is rotated', async () => {
	await withDatabase(async (sql, rotate) => {
		await sql.unsafe('CREATE TABLE users (id SERIAL PRIMARY KEY, mfa_secret TEXT)');
		await addCustomer(sql, 'P-1');
		// Under a key the keyring does not hold, a lookup of another value, and no lookup value.
		await sql`INSERT INTO customers (passport) VALUES ('enc:v2:gone:AAAA')`;
		await sql`INSERT INTO customers (passport, passport_lookup)
			VALUES (${old.encrypt('P-3', 'customers.passport')}, 'another')`;
		await sql`INSERT INTO customers (passport, passport_lookup) VALUES (NULL, 'left')`;
		// Two plaintext rows that normalise to one unique lookup.
		await sql`INSERT INTO customers (passport) VALUES ('P-5'), ('P-5')`;
		await addCustomer(sql, 'P-7');
		await sql`INSERT INTO users (mfa_secret) VALUES ('NEVERENCRYPTED')`;
		await sql`INSERT INTO notes (body) VALUES (${old.encrypt('kept', 'notes.body')})`;
		await sql.unsafe('DROP TABLE parcels');

		const error = await failureOf(rotate({ mfa: true }));

		expect(error.message.split('\n').slice(1, -1).sort()).toEqual([
			'  customers.passport row 2: cannot be decrypted with the keyring',
			'  customers.passport row 3: has a lookup that does not match its value: was lookupKey changed?',
			'  customers.passport row 4: has a lookup but no value',
			'  customers.passport row 6: could not be read or written',
			'  parcels.address: could not be read or written',
			'  users.mfa_secret row 1: is not encrypted',
		]);
		expect(error.message).not.toContain('P-3');
		expect(error.message).not.toContain('NEVERENCRYPTED');
		expect(error.cause).toBeInstanceOf(Error);

		const rows = await sql`SELECT id, passport FROM customers WHERE id IN (1, 5, 7) ORDER BY id`;

		expect(
			rows.map((row: { passport: string }) => current.decrypt(row.passport, 'customers.passport')),
		).toEqual(['P-1', 'P-5', 'P-7']);

		const [note] = await sql`SELECT body FROM notes`;

		expect(current.decrypt(note.body, 'notes.body')).toBe('kept');
	});
});

test('the audit reports a value left under another key, and a row a policy holds back', async () => {
	await withDatabase(async (sql, rotate) => {
		await addCustomer(sql, 'P-1');
		await addCustomer(sql, 'P-2');

		const stale = old.encrypt('P-1', 'customers.passport');

		// A writer still on the old key, writing behind the cursor.
		await sql.unsafe(`CREATE FUNCTION stale_write() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF NEW.id = 2 THEN UPDATE customers SET passport = '${stale}' WHERE id = 1; END IF;
				RETURN NEW;
			END $$`);
		await sql.unsafe(
			'CREATE TRIGGER stale_write AFTER UPDATE ON customers FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION stale_write()',
		);

		expect((await failureOf(rotate())).message).toContain(
			'  customers.passport row 1: is not under the active key',
		);

		await sql.unsafe(`CREATE OR REPLACE FUNCTION stale_write() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RETURN NULL; END $$`);
		await sql.unsafe('DROP TRIGGER stale_write ON customers');
		await sql.unsafe(
			'CREATE TRIGGER stale_write BEFORE UPDATE ON customers FOR EACH ROW EXECUTE FUNCTION stale_write()',
		);

		expect((await failureOf(rotate())).message).toContain(
			'  customers.passport row 1: was not updated',
		);
	});
});

/** The statements of a `docs/database-roles.md` table row, for the operations login. */
async function documentedGrants(row: string): Promise<string[]> {
	const page = await readFile(resolve(import.meta.dir, '../../docs/database-roles.md'), 'utf8');

	const line = page.split('\n').find((candidate) => candidate.startsWith(`| ${row}`));

	return [...(line?.split('|')[2] ?? '').matchAll(/`([^`]+ ON [^`]+)`|`([A-Z, ]+)` on each/g)].map(
		([, grant, each]) => grant ?? `${each} ON customers, parcels, notes`,
	);
}

test('the documented operations grants are enough to rotate and to start', async () => {
	await withDatabase(async (sql, rotate, url) => {
		const role = `rotation_operations_${crypto.randomUUID().replaceAll('-', '')}`;

		await sql.unsafe(
			'CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT, email_lookup TEXT, mfa_secret TEXT, password TEXT)',
		);
		await sql.unsafe(
			'CREATE TABLE webhooks (id SERIAL PRIMARY KEY, workspace_id INTEGER NOT NULL, secret TEXT)',
		);
		await sql`INSERT INTO users (email, email_lookup, mfa_secret) VALUES (
			${old.encrypt('a@example.test', 'users.email')},
			${old.lookup('a@example.test', 'users.email')},
			${old.encrypt('JBSWY3DP', MFA_PURPOSE)})`;
		await sql`INSERT INTO webhooks (workspace_id, secret) VALUES (7, ${old.encrypt('s', webhookPurpose(7))})`;
		await addCustomer(sql, 'P-1');
		await sql`INSERT INTO parcels (address) VALUES (${old.encrypt('Street', 'parcels.address')})`;
		await sql`INSERT INTO notes (body) VALUES (${old.encrypt('Note', 'notes.body')})`;
		await sql.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'operations' NOSUPERUSER BYPASSRLS`);

		try {
			const grants = [
				...(await documentedGrants('The server and workers, with `encryptEmail`')),
				...(await documentedGrants('[Encryption rotation]')),
			];

			expect(grants).toHaveLength(4);
			await sql.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);

			for (const grant of grants) {
				await sql.unsafe(`GRANT ${grant} TO ${role}`);
			}

			const restricted = new URL(url);

			restricted.username = role;
			restricted.password = 'operations';

			class Account extends defineModel({
				table: 'users',
				fields: { id: field.number(), email: encrypted({ lookup: 'email_lookup' }) },
			}) {}

			expect(
				await rotate({
					models: [Account, Customer, Parcel, Note],
					mfa: true,
					webhooks: true,
					rls: true,
					url: restricted.href,
				}),
			).toBe(6);

			const operations = new SQL(restricted.href);

			try {
				await assertStoredEmailForm(
					async ({ text }) => await operations.unsafe(text),
					'operations',
					current,
					{ debug() {}, info() {}, warn() {}, error() {} },
				);
			} finally {
				await operations.close();
			}
		} finally {
			await sql.unsafe(`DROP OWNED BY ${role}`);
			await sql.unsafe(`DROP ROLE ${role}`);
		}
	});
});

test('a key column that repeats is refused before anything in it is rewritten', async () => {
	await withDatabase(async (sql, rotate) => {
		await sql.unsafe(
			'CREATE TABLE tickets (workspace_id INTEGER, id INTEGER, body TEXT, PRIMARY KEY (workspace_id, id))',
		);
		// Neither a partial index nor one over two columns makes the key name one row.
		await sql.unsafe('CREATE UNIQUE INDEX ON tickets (id) WHERE workspace_id = 1');

		const stored = old.encrypt('text', 'tickets.body');

		await sql`INSERT INTO tickets (workspace_id, id, body)
			SELECT 1, id, ${stored} FROM generate_series(1, 100) AS id`;
		await sql`INSERT INTO tickets (workspace_id, id, body) VALUES (2, 100, ${stored})`;
		await addCustomer(sql, 'P-1');

		expect((await failureOf(rotate({ models: [Ticket, Customer] }))).message).toContain(
			'  tickets.body: the key column id needs a single-column unique, non-partial index',
		);

		const [{ untouched }] =
			await sql`SELECT count(*)::int AS untouched FROM tickets WHERE body = ${stored}`;

		expect(untouched).toBe(101);

		const [customer] = await sql`SELECT passport FROM customers`;

		expect(current.decrypt(customer.passport, 'customers.passport')).toBe('P-1');
	});
});

test('a lookup added to an encrypted column is filled', async () => {
	await withDatabase(async (sql, rotate) => {
		await sql`INSERT INTO customers (passport) VALUES
			(${old.encrypt('P-1', 'customers.passport')}),
			(${current.encrypt('P-2', 'customers.passport')})`;

		expect(await rotate()).toBe(2);

		const rows = await sql`SELECT passport_lookup FROM customers ORDER BY id`;

		expect(rows.map((row: { passport_lookup: string }) => row.passport_lookup)).toEqual([
			current.lookup('P-1', 'customers.passport'),
			current.lookup('P-2', 'customers.passport'),
		]);
	});
});

test('a batch PostgreSQL aborts for a conflict runs again and is counted once', async () => {
	await withDatabase(async (sql, rotate) => {
		await addCustomer(sql, 'P-1');
		await addCustomer(sql, 'P-2');
		// A sequence keeps its value through a rollback, so only the first write of row 2 fails.
		await sql.unsafe('CREATE SEQUENCE writes');
		await sql.unsafe(`CREATE FUNCTION conflict_once() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF NEW.id = 2 AND nextval('writes') = 1 THEN
					RAISE EXCEPTION 'conflict' USING ERRCODE = 'serialization_failure';
				END IF;
				RETURN NEW;
			END $$`);
		await sql.unsafe(
			'CREATE TRIGGER conflict_once BEFORE UPDATE ON customers FOR EACH ROW EXECUTE FUNCTION conflict_once()',
		);

		expect(await rotate()).toBe(2);
	});
});

test('a column names its first failed rows and counts the others', async () => {
	await withDatabase(async (sql, rotate) => {
		await sql`INSERT INTO customers (passport)
			SELECT 'enc:v2:gone:AAAA' FROM generate_series(1, 23)`;

		const stale = old.encrypt('text', 'notes.body');

		await sql`INSERT INTO notes (body) SELECT ${stale} FROM generate_series(1, 25)`;
		// Every write is followed by one that puts the old value back.
		await sql.unsafe(`CREATE FUNCTION stale_write() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN NEW.body := '${stale}'; RETURN NEW; END $$`);
		await sql.unsafe(
			'CREATE TRIGGER stale_write BEFORE UPDATE ON notes FOR EACH ROW EXECUTE FUNCTION stale_write()',
		);

		const lines = (await failureOf(rotate())).message.split('\n').slice(1, -1);

		const of = (column: string) => lines.filter((line) => line.startsWith(`  ${column}`));

		expect(of('customers.passport')).toHaveLength(21);
		expect(of('customers.passport').at(-1)).toBe('  customers.passport: and 3 more');
		expect(of('notes.body')).toHaveLength(21);
		expect(of('notes.body')[0]).toEndWith(': is not under the active key');
		expect(of('notes.body').at(-1)).toBe('  notes.body: and 5 more');
	});
});
