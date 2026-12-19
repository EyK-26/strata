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
	const [setting, guarded, ...rest] = Schema.builder().dropIfEmpty('projects').toSql();

	expect(setting).toBe('SET LOCAL row_security = off');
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
