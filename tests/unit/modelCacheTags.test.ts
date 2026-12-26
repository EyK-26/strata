import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { cacheTagsForModelWrite } from '#bootstrap/cache/modelCacheTags';

import { fixtureModules } from '../helpers/fixtureModules';

const FIXTURE_MODULES = join(import.meta.dir, '../fixtures/discover-modules');

const modules = await fixtureModules(FIXTURE_MODULES);

describe('cacheTagsForModelWrite', () => {
	test('maps organization writes to organization and report tags', () => {
		expect(cacheTagsForModelWrite('organization', 'created', modules)).toEqual([
			'organizations',
			'reports',
		]);
	});

	test('adds project tags when an organization is deleted', () => {
		expect(cacheTagsForModelWrite('organization', 'deleted', modules)).toEqual([
			'organizations',
			'reports',
			'projects',
		]);
	});

	test('falls back to a pluralized table tag for unknown models', () => {
		expect(cacheTagsForModelWrite('invoice', 'updated', modules)).toEqual(['invoices']);
		expect(cacheTagsForModelWrite('notes', 'updated', [])).toEqual(['notes']);
	});

	test('returns no tags for audit log writes', () => {
		expect(cacheTagsForModelWrite('audit_log', 'created', modules)).toEqual([]);
	});
});
