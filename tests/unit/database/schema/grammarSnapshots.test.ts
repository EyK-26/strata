import { describe, expect, test } from 'bun:test';

import { Blueprint, compileBlueprint } from '@getstrata/core/database/schema';

import {
	defaultIndexName,
	indexIdentifier,
} from '../../../../src/core/database/schema/grammars/compileStatements';

test('default index names keep identifiers through 63 UTF-8 bytes and hash longer names', () => {
	for (const table of ['a'.repeat(50), 'a'.repeat(51), 'é'.repeat(25), `é${'a'.repeat(49)}`]) {
		expect(defaultIndexName(table, ['x'], 'index')).toBe(`idx_${table}_x_index`);
	}

	for (const table of ['a'.repeat(52), `a${'é'.repeat(25)}a`]) {
		const name = defaultIndexName(table, ['x'], 'index');

		expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
		expect(name).toMatch(/_[a-f0-9]{16}$/);
		expect(name).not.toContain('�');
		expect(name).toBe(defaultIndexName(table, ['x'], 'index'));
		expect(name).not.toBe(defaultIndexName(table, ['y'], 'index'));
	}
});

test('dropIndex resolves names over 63 bytes like index creation and validates identifiers', () => {
	const drop = (table: string, name: string) => {
		const blueprint = new Blueprint(table, 'alter');

		blueprint.dropIndex(name);

		return compileBlueprint('pgsql', blueprint);
	};

	for (const length of [62, 63]) {
		const name = `idx_${'a'.repeat(length - 10)}_index`;

		expect(drop('invoices', name)).toEqual([`DROP INDEX IF EXISTS "${name}"`]);
		expect(indexIdentifier(name)).toBe(name);
	}

	const table = 'a'.repeat(52);

	const name = `idx_${table}_x_index`;

	const [statement] = drop(table, name);

	expect(Buffer.byteLength(name)).toBe(64);
	expect(statement).toStartWith('DO $strata_drop_index$');
	expect(statement).toContain(`'${defaultIndexName(table, ['x'], 'index')}'`);
	expect(statement).toContain(`'${name.slice(0, 63)}'`);
	expect(statement).toContain(`derived = '${name}'`);

	// Multibyte identifiers never reach SQL: creation and drop reject them alike.
	for (const invalid of [`idx_${'é'.repeat(30)}_x_index`, 'idx_é_x_index']) {
		expect(() => drop('invoices', invalid)).toThrow('Invalid SQL identifier');
		const blueprint = new Blueprint('invoices', 'alter');

		blueprint.index('x', { name: invalid });
		expect(() => compileBlueprint('pgsql', blueprint)).toThrow('Invalid SQL identifier');
	}

	expect(() => drop('invoicé', 'idx_invoices_x_index')).toThrow('Invalid SQL identifier');
	expect(() => drop('invoicé', name)).toThrow('Invalid SQL identifier');
});

function buildSampleBlueprint(): Blueprint {
	const blueprint = new Blueprint('posts', 'create');

	blueprint.id();
	blueprint.string('title');
	blueprint.text('body').nullable();
	blueprint.boolean('published').default(false);
	blueprint.foreignId('user_id').constrained('users').cascadeOnDelete();
	blueprint.timestamps();
	blueprint.softDeletes();
	blueprint.unique(['user_id', 'title']);
	blueprint.index(['published'], { name: 'idx_posts_published' });

	return blueprint;
}

describe('PostgresGrammar', () => {
	test('compiles create table blueprint', () => {
		const sql = compileBlueprint('pgsql', buildSampleBlueprint());

		expect(sql).toEqual([
			`CREATE TABLE "posts" (
  "id" SERIAL PRIMARY KEY,
  "title" TEXT NOT NULL,
  "body" TEXT NULL,
  "published" BOOLEAN NOT NULL DEFAULT FALSE,
  "user_id" BIGINT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "deleted_at" TIMESTAMPTZ NULL,
  UNIQUE ("user_id", "title")
)`,
			`CREATE INDEX IF NOT EXISTS "idx_posts_published" ON "posts"("published")`,
		]);
	});

	test('compiles partial and gin indexes', () => {
		const blueprint = new Blueprint('notification', 'create');

		blueprint.id();
		blueprint.partialIndex(['user_id'], 'read_at IS NULL', 'idx_notification_user_unread');
		blueprint.ginIndex('search_vector', 'idx_notification_search');

		expect(compileBlueprint('pgsql', blueprint)).toEqual([
			`CREATE TABLE "notification" (
  "id" SERIAL PRIMARY KEY
)`,
			`CREATE INDEX IF NOT EXISTS "idx_notification_user_unread" ON "notification"("user_id") WHERE read_at IS NULL`,
			`CREATE INDEX IF NOT EXISTS "idx_notification_search" ON "notification" USING GIN("search_vector")`,
		]);
	});

	test('compiles alter table additions', () => {
		const blueprint = new Blueprint('users', 'alter');

		blueprint.string('stripe_customer_id').nullable().unique();
		blueprint.softDeletes();
		blueprint.index(['deleted_at'], { name: 'idx_users_deleted_at' });

		expect(compileBlueprint('pgsql', blueprint)).toEqual([
			`ALTER TABLE "users"
ADD COLUMN IF NOT EXISTS "stripe_customer_id" TEXT NULL UNIQUE`,
			`ALTER TABLE "users"
ADD COLUMN IF NOT EXISTS "deleted_at" TIMESTAMPTZ NULL`,
			`CREATE INDEX IF NOT EXISTS "idx_users_deleted_at" ON "users"("deleted_at")`,
		]);
	});

	test('compiles soft-delete removal as index and column drops', () => {
		const blueprint = new Blueprint('users', 'alter');

		blueprint.dropSoftDeletes();

		expect(compileBlueprint('pgsql', blueprint)).toEqual([
			`ALTER TABLE "users" DROP COLUMN IF EXISTS "deleted_at"`,
			`DROP INDEX IF EXISTS "idx_users_deleted_at"`,
		]);
	});
});

describe('SchemaBuilder integration', () => {
	test('drops tables with cascade on postgres', () => {
		const blueprint = new Blueprint('sessions', 'drop');

		expect(compileBlueprint('pgsql', blueprint)).toEqual([
			'DROP TABLE IF EXISTS "sessions" CASCADE',
		]);
	});
});

describe('commerce schema contracts', () => {
	test('preserves explicit PostgreSQL varchar bounds without changing unbounded strings', () => {
		const table = new Blueprint('notes', 'create');

		table.string('note', 500);
		table.string('legacy');
		expect(compileBlueprint('pgsql', table)[0]).toContain('"note" VARCHAR(500) NOT NULL');
		expect(compileBlueprint('pgsql', table)[0]).toContain('"legacy" TEXT NOT NULL');
		for (const length of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => table.string('invalid', length)).toThrow('positive safe integer');
		}
	});

	test('compiles single-column and named composite uniqueness on create', () => {
		const table = new Blueprint('identity', 'create');

		table.text('provider_key');
		table.integer('tenant_id');
		table.unique('provider_key', 'provider_identity');
		table.unique(['tenant_id', 'provider_key'], 'tenant_identity');
		const sql = compileBlueprint('pgsql', table)[0];

		expect(sql).toContain('CONSTRAINT "provider_identity" UNIQUE ("provider_key")');
		expect(sql).toContain('CONSTRAINT "tenant_identity" UNIQUE ("tenant_id", "provider_key")');
	});

	test('compiles named composite foreign keys and table checks for create and alter', () => {
		for (const driver of ['pgsql'] as const) {
			const table = new Blueprint('payments', 'create');

			table.integer('tenant_id');
			table.integer('order_id');
			table.foreignKey(['tenant_id', 'order_id'], 'orders', ['tenant_id', 'id'], {
				name: 'payment_binding',
				onDelete: 'restrict',
			});
			table.check('order_id > tenant_id', 'payment_check');
			const create = compileBlueprint(driver, table)[0];

			expect(create).toContain(
				'CONSTRAINT "payment_binding" FOREIGN KEY ("tenant_id", "order_id") REFERENCES "orders"("tenant_id", "id") ON DELETE RESTRICT',
			);
			expect(create).toContain('CONSTRAINT "payment_check" CHECK (order_id > tenant_id)');
			const alter = new Blueprint('payments', 'alter');

			alter.foreignKey(['tenant_id', 'order_id'], 'orders', ['tenant_id', 'id']);
			alter.check('order_id > tenant_id', 'payment_check');

			expect(compileBlueprint(driver, alter)).toEqual([
				'ALTER TABLE "payments" ADD FOREIGN KEY ("tenant_id", "order_id") REFERENCES "orders"("tenant_id", "id")',
				'ALTER TABLE "payments" ADD CONSTRAINT "payment_check" CHECK (order_id > tenant_id)',
			]);
		}
	});

	test('rejects invalid constraints and snapshots caller column arrays', () => {
		const table = new Blueprint('payments', 'create');

		expect(() => table.foreignKey([], 'orders', [])).toThrow('nonempty');
		expect(() => table.foreignKey(['id'], 'orders', ['tenant_id', 'id'])).toThrow('match');
		expect(() => table.check(' ')).toThrow('must not be empty');
		const local = ['order_id'],
			remote = ['id'];

		table.foreignKey(local, 'orders', remote);
		local.push('tenant_id');
		remote[0] = 'other';
		expect(table.foreignKeys[0]?.columns).toEqual(['order_id']);
		expect(table.foreignKeys[0]?.referencesColumns).toEqual(['id']);
	});
});
