import { describe, expect, test } from 'bun:test';

import * as databaseBarrel from '../../src/core/database/index.ts';

describe('@getstrata/core/database barrel', () => {
	test('every runtime export resolves to a defined value', () => {
		const undefinedExports = Object.entries(databaseBarrel)
			.filter(([, value]) => value === undefined)
			.map(([name]) => name);

		expect(undefinedExports).toEqual([]);
	});

	test('exposes the documented database entry points', () => {
		const exported = new Map<string, unknown>(Object.entries(databaseBarrel));

		for (const name of [
			'TableQuery',
			'Model',
			'ModelQuery',
			'Factory',
			'defineFactory',
			'Schema',
			'createDatabaseConnection',
			'currentSqlDialect',
			'defineTable',
			'mapDatabaseError',
		]) {
			expect(exported.has(name)).toBe(true);
			expect(exported.get(name)).toBeDefined();
		}
	});

	test('keeps constructor and Factory namespace exports callable', () => {
		const exported = new Map<string, unknown>(Object.entries(databaseBarrel));

		for (const name of ['TableQuery', 'Model', 'Factory']) {
			expect(typeof exported.get(name)).toBe('function');
		}
	});
});
