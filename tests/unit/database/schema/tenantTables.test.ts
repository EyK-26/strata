import { expect, test } from 'bun:test';

import { Schema } from '@getstrata/core/database/schema';
import { enableTenantRlsSql } from '@getstrata/core/tenant/enableTenantRls';

test('enableTenantRls publishes the table under the tenant isolation policy', () => {
	expect(Schema.builder().enableTenantRls('projects').toSql()).toEqual([
		enableTenantRlsSql('projects'),
	]);
	expect(enableTenantRlsSql('projects')).toContain(
		'ALTER TABLE projects FORCE ROW LEVEL SECURITY;',
	);
	expect(() => Schema.builder().enableTenantRls('projects; DROP TABLE users')).toThrow(
		'Invalid SQL identifier',
	);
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
	const schema = Schema.builder().createTenantTable(
		'projects',
		(table) => {
			table.bigId();
			table.foreignId('customer_id').constrainedToTenant('customers', 'workspace_id', 'tenant_id');
		},
		'workspace_id',
	);

	const [create, ...rest] = schema.toSql();

	expect(create).toContain('"workspace_id" BIGINT NOT NULL REFERENCES "tenant"("id")');
	expect(create).toContain('UNIQUE ("workspace_id", "id")');
	expect(create).toContain(
		'FOREIGN KEY ("workspace_id", "customer_id") REFERENCES "customers"("tenant_id", "id")',
	);
	expect(create).toContain('ALTER TABLE projects FORCE ROW LEVEL SECURITY;');
	expect(create).toContain('"workspace_id" = app_current_tenant_id()');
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
