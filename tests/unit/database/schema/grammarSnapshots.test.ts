import { describe, expect, test } from 'bun:test';

import { Blueprint } from '#core/database/schema/blueprint';
import { compileBlueprint } from '#core/database/schema/grammars/compileStatements';

import { indexIdentifier } from '../../../../src/core/database/schema/grammars/compileStatements';

test('index names keep identifiers through 63 UTF-8 bytes and hash longer names', () => {
	for (const table of ['a'.repeat(50), 'a'.repeat(51), 'é'.repeat(25), `é${'a'.repeat(49)}`]) {
		expect(indexIdentifier(`idx_${table}_x_index`)).toBe(`idx_${table}_x_index`);
	}

	for (const table of ['a'.repeat(52), `a${'é'.repeat(25)}a`]) {
		const name = indexIdentifier(`idx_${table}_x_index`);

		expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
		expect(name).toMatch(/_[a-f0-9]{16}$/);
		expect(name).not.toContain('�');
		expect(name).toBe(indexIdentifier(`idx_${table}_x_index`));
		expect(name).not.toBe(indexIdentifier(`idx_${table}_y_index`));
	}
});

test('dropIndex resolves names over 63 bytes like index creation and validates identifiers', () => {
	const drop = (table: string, name: string) => {
		const blueprint = new Blueprint(table, 'alter');

		blueprint.dropIndex(name);

		return compileBlueprint(blueprint);
	};

	for (const length of [62, 63]) {
		const name = `idx_${'a'.repeat(length - 10)}_index`;

		expect(drop('invoices', name)).toEqual([`DROP INDEX "${name}"`]);
		expect(indexIdentifier(name)).toBe(name);
	}

	const table = 'a'.repeat(52);

	const name = `idx_${table}_x_index`;

	expect(Buffer.byteLength(name)).toBe(64);
	const created = new Blueprint(table, 'alter');

	created.index('x');
	expect(compileBlueprint(created)).toEqual([
		`CREATE INDEX "${indexIdentifier(name)}" ON "${table}"("x")`,
	]);
	expect(drop(table, name)).toEqual([`DROP INDEX "${indexIdentifier(name)}"`]);

	// Multibyte identifiers never reach SQL: creation and drop reject them alike.
	for (const invalid of [`idx_${'é'.repeat(30)}_x_index`, 'idx_é_x_index']) {
		expect(() => drop('invoices', invalid)).toThrow('Invalid SQL identifier');
		const blueprint = new Blueprint('invoices', 'alter');

		blueprint.index('x', { name: invalid });
		expect(() => compileBlueprint(blueprint)).toThrow('Invalid SQL identifier');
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

describe('compileBlueprint', () => {
	test('compiles create table blueprint', () => {
		const sql = compileBlueprint(buildSampleBlueprint());

		expect(sql).toEqual([
			`CREATE TABLE "posts" (
  "id" SERIAL PRIMARY KEY,
  "title" TEXT NOT NULL,
  "body" TEXT NULL,
  "published" BOOLEAN NOT NULL DEFAULT FALSE,
  "user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "deleted_at" TIMESTAMPTZ NULL,
  UNIQUE ("user_id", "title")
)`,
			`CREATE INDEX "idx_posts_published" ON "posts"("published")`,
		]);
	});

	test('compiles partial and gin indexes', () => {
		const blueprint = new Blueprint('notification', 'create');

		blueprint.id();
		blueprint.partialIndex(['user_id'], 'read_at IS NULL', 'idx_notification_user_unread');
		blueprint.ginIndex('search_vector', 'idx_notification_search');

		expect(compileBlueprint(blueprint)).toEqual([
			`CREATE TABLE "notification" (
  "id" SERIAL PRIMARY KEY
)`,
			`CREATE INDEX "idx_notification_user_unread" ON "notification"("user_id") WHERE read_at IS NULL`,
			`CREATE INDEX "idx_notification_search" ON "notification" USING GIN("search_vector")`,
		]);
	});

	test('compiles alter table additions', () => {
		const blueprint = new Blueprint('users', 'alter');

		blueprint.string('stripe_customer_id').nullable().unique();
		blueprint.softDeletes();
		blueprint.index(['deleted_at'], { name: 'idx_users_deleted_at' });

		expect(compileBlueprint(blueprint)).toEqual([
			`ALTER TABLE "users"
ADD COLUMN "stripe_customer_id" TEXT NULL UNIQUE`,
			`ALTER TABLE "users"
ADD COLUMN "deleted_at" TIMESTAMPTZ NULL`,
			`CREATE INDEX "idx_users_deleted_at" ON "users"("deleted_at")`,
		]);
	});

	test('drops what soft deletes added, and indexes before the columns under them', () => {
		const blueprint = new Blueprint('users', 'alter');

		blueprint.dropSoftDeletes();
		blueprint.dropIndex('idx_users_deleted_at');

		expect(compileBlueprint(blueprint)).toEqual([
			`DROP INDEX "idx_users_deleted_at"`,
			`ALTER TABLE "users" DROP COLUMN "deleted_at"`,
		]);
	});
});

describe('SchemaBuilder integration', () => {
	test('drops a table', () => {
		const blueprint = new Blueprint('sessions', 'drop');

		expect(compileBlueprint(blueprint)).toEqual(['DROP TABLE "sessions"']);
	});
});

describe('commerce schema contracts', () => {
	test('preserves explicit PostgreSQL varchar bounds without changing unbounded strings', () => {
		const table = new Blueprint('notes', 'create');

		table.string('note', 500);
		table.string('legacy');
		expect(compileBlueprint(table)[0]).toContain('"note" VARCHAR(500) NOT NULL');
		expect(compileBlueprint(table)[0]).toContain('"legacy" TEXT NOT NULL');
		for (const length of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => table.string('invalid', length)).toThrow('positive safe integer');
		}
	});

	test('compiles single-column and named composite uniqueness on create', () => {
		const table = new Blueprint('identity', 'create');

		table.text('provider_key');
		table.integer('workspace_id');
		table.unique('provider_key', 'provider_identity');
		table.unique(['workspace_id', 'provider_key'], 'workspace_identity');
		const sql = compileBlueprint(table)[0];

		expect(sql).toContain('CONSTRAINT "provider_identity" UNIQUE ("provider_key")');
		expect(sql).toContain(
			'CONSTRAINT "workspace_identity" UNIQUE ("workspace_id", "provider_key")',
		);
	});

	test('compiles named composite foreign keys and table checks for create and alter', () => {
		const table = new Blueprint('payments', 'create');

		table.integer('workspace_id');
		table.integer('order_id');
		table.foreignKey(['workspace_id', 'order_id'], 'orders', ['workspace_id', 'id'], {
			name: 'payment_binding',
			onDelete: 'restrict',
		});
		table.check('order_id > workspace_id', 'payment_check');
		const create = compileBlueprint(table)[0];

		expect(create).toContain(
			'CONSTRAINT "payment_binding" FOREIGN KEY ("workspace_id", "order_id") REFERENCES "orders"("workspace_id", "id") ON DELETE RESTRICT',
		);
		expect(create).toContain('CONSTRAINT "payment_check" CHECK (order_id > workspace_id)');
		const alter = new Blueprint('payments', 'alter');

		alter.foreignKey(['workspace_id', 'order_id'], 'orders', ['workspace_id', 'id']);
		alter.check('order_id > workspace_id', 'payment_check');

		expect(compileBlueprint(alter)).toEqual([
			'ALTER TABLE "payments" ADD FOREIGN KEY ("workspace_id", "order_id") REFERENCES "orders"("workspace_id", "id")',
			'ALTER TABLE "payments" ADD CONSTRAINT "payment_check" CHECK (order_id > workspace_id)',
		]);
	});

	test('rejects invalid constraints and snapshots caller column arrays', () => {
		const table = new Blueprint('payments', 'create');

		expect(() => table.foreignKey([], 'orders', [])).toThrow('nonempty');
		expect(() => table.foreignKey(['id'], 'orders', ['workspace_id', 'id'])).toThrow('match');
		expect(() => table.check(' ')).toThrow('must not be empty');
		const local = ['order_id'],
			remote = ['id'];

		table.foreignKey(local, 'orders', remote);
		local.push('workspace_id');
		remote[0] = 'other';
		expect(table.foreignKeys[0]?.columns).toEqual(['order_id']);
		expect(table.foreignKeys[0]?.referencesColumns).toEqual(['id']);
	});
});
