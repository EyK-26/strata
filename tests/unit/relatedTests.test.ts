import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { affectedTests, resolveSpecifier } from '../../scripts/related-tests.ts';

const repository = join(import.meta.dir, '../..');

const at = (path: string) => join(repository, path);

describe('related tests', () => {
	test('resolves relative, wildcard-alias and exact-alias specifiers to repository files', () => {
		const from = at('src/bootstrap/application.ts');

		expect(resolveSpecifier(from, './env')).toBe(at('src/bootstrap/env.ts'));
		expect(resolveSpecifier(from, '@getstrata/core/config/envSchema')).toBe(
			at('src/core/config/envSchema.ts'),
		);
		expect(resolveSpecifier(from, '#strata-orm-runtime')).toBe(
			at('src/core/database/ormRuntime.ts'),
		);
		expect(resolveSpecifier(from, 'node:path')).toBeUndefined();
		expect(resolveSpecifier(from, './missing-module')).toBeUndefined();
	});

	test('follows importers transitively and keeps only unit and integration tests', () => {
		const importers = new Map([
			[at('src/a.ts'), new Set([at('src/b.ts')])],
			[at('src/b.ts'), new Set([at('tests/unit/b.test.ts'), at('tests/e2e/b.test.ts')])],
			[at('src/c.ts'), new Set([at('tests/integration/c.integration.test.ts')])],
		]);

		expect(affectedTests([at('src/a.ts')], importers)).toEqual(['tests/unit/b.test.ts']);
		expect(affectedTests([at('src/a.ts'), at('src/c.ts')], importers)).toEqual([
			'tests/integration/c.integration.test.ts',
			'tests/unit/b.test.ts',
		]);
		expect(affectedTests([at('tests/unit/own.test.ts')], new Map())).toEqual([
			'tests/unit/own.test.ts',
		]);
	});
});
