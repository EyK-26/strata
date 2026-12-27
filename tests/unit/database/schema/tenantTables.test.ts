import { expect, test } from 'bun:test';

import { Schema } from '#core/database/schema/index';
import { enableTenantRlsSql } from '#core/tenant/enableTenantRls';

test('createTenantTable defaults an integer tenant column to the current workspace', () => {
	const [create] = Schema.builder()
		.createTenantTable('projects', (table) => {
			table.id();
		})
		.toSql();

	expect(create).toContain(
		'"tenant_id" INTEGER NOT NULL DEFAULT app_current_tenant_id() REFERENCES "tenant"("id")',
	);
	expect(create).toContain('UNIQUE ("tenant_id", "id")');
	expect(create).toContain(enableTenantRlsSql('projects'));
	expect(() =>
		Schema.builder().createTenantTable('projects; DROP TABLE users', (table) => {
			table.id();
		}),
	).toThrow('Invalid SQL identifier');
});

test('dropIfEmpty checks for rows with row security off before dropping, except on fresh', () => {
	const [guarded, ...rest] = Schema.builder().dropIfEmpty('projects').toSql();

	expect(guarded).toContain("PERFORM set_config('row_security', 'off', true);");
	expect(guarded).toContain("PERFORM set_config('row_security', previous, true);");
	expect(guarded).toContain('LOCK TABLE "projects" IN ACCESS EXCLUSIVE MODE;');
	expect(guarded).toContain(
		`IF EXISTS (SELECT 1 FROM "projects") THEN\n    RAISE EXCEPTION 'Cannot roll back projects while it contains data.';`,
	);
	expect(guarded).toContain('DROP TABLE "projects";');
	expect(rest).toEqual([]);

	expect(Schema.builder().dropIfEmpty('projects', { operation: 'fresh' }).toSql()).toEqual([
		'DROP TABLE "projects"',
	]);
	// The name is interpolated into PL/pgSQL, so only plain identifiers pass.
	expect(() => Schema.builder().dropIfEmpty("projects'; --")).toThrow('Invalid SQL identifier');
});

test('createTenantTable pairs tenant ownership and custom foreign keys under forced RLS', () => {
	const schema = Schema.builder().createTenantTable('projects', (table) => {
		table.bigId();
		table.foreignId('customer_id').constrainedToTenant('customers', 'tenant_id', 'account_id');
	});

	const [create, ...rest] = schema.toSql();

	expect(create).toContain('UNIQUE ("tenant_id", "id")');
	expect(create).toContain(
		'FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("account_id", "id")',
	);
	expect(create).toContain('ALTER TABLE projects FORCE ROW LEVEL SECURITY;');
	expect(create).toContain('tenant_id = app_current_tenant_id()');
	expect(rest).toEqual([]);
});

test('compile PostgreSQL column types and composite primary keys', () => {
	const [create] = Schema.builder()
		.create('bookmarks', (table) => {
			table.bigInteger('user_id');
			table.bigInteger('article_id');
			table.primary(['user_id', 'article_id']);
			table.decimal('weight', 12, 4);
			table.float('priority');
			table.date('scheduled_for');
			table.time('scheduled_at');
			table.enum('state', ['draft', "editor's review", 'file\\review']);
			table.binary('preview');
		})
		.toSql();

	expect(create).toContain('PRIMARY KEY ("user_id", "article_id")');
	expect(create).toContain('"weight" NUMERIC(12, 4)');
	expect(create).toContain('"priority" DOUBLE PRECISION');
	expect(create).toContain('"scheduled_for" DATE');
	expect(create).toContain('"scheduled_at" TIME');
	expect(create).toContain(
		`"state" TEXT NOT NULL CHECK ("state" IN ('draft', 'editor''s review', E'file\\\\review'))`,
	);
	expect(create).toContain('"preview" BYTEA');
});

test('tenant schema requires an unambiguous owner and primary key before emitting SQL', () => {
	const schema = Schema.builder();

	expect(() =>
		schema.createTenantTable('projects', (table) => {
			table.id();
			table.integer('tenant_id');
		}),
	).toThrow('one non-null tenant identifier');
	expect(() =>
		schema.createTenantTable('projects', (table) => {
			table.string('name');
		}),
	).toThrow('requires a primary key');
	expect(() =>
		schema.createTenantTable('projects', (table) => {
			table.id();
			table.foreignId('customer_id').constrainedToTenant('customers', 'tenant_id', 'id');
		}),
	).toThrow('distinct from id');
	expect(() =>
		schema.create('projects', (table) => {
			table.id();
			table.primary(['id']);
		}),
	).toThrow('either a table primary key or a primary column');
	expect(() =>
		schema.create('projects', (table) => {
			table.primary(['id', 'id']);
		}),
	).toThrow('distinct columns');
	expect(schema.toSql()).toEqual([]);
});

test('PostgreSQL numeric and enum declarations catch invalid bounds before migration', () => {
	const schema = Schema.builder();

	for (const [precision, scale] of [
		[0, 0],
		[1001, 0],
		[2.5, 2],
		[undefined, 1],
		[4, -1001],
		[4, 1001],
	] as const) {
		expect(() =>
			schema.create('prices', (table) => {
				table.decimal('amount', precision, scale);
			}),
		).toThrow('NUMERIC requires');
	}

	for (const precision of [0, 54, 1.5]) {
		expect(() =>
			schema.create('prices', (table) => {
				table.float('score', precision);
			}),
		).toThrow('FLOAT precision');
	}

	for (const members of [[], ['same', 'same'], ['bad\0value'], ['\ud800']]) {
		expect(() =>
			schema.create('prices', (table) => {
				table.enum('currency', members);
			}),
		).toThrow('distinct PostgreSQL text');
	}

	expect(schema.toSql()).toEqual([]);
	const [sql] = schema
		.create('prices', (table) => {
			table.decimal('amount');
			table.float('score', 53);
		})
		.toSql();

	expect(sql).toContain('"amount" NUMERIC NOT NULL');
	expect(sql).toContain('"score" FLOAT(53) NOT NULL');
});
