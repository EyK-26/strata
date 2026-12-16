import { describe, expect, test } from 'bun:test';

import {
	foreignKeyFromTable,
	pivotTableName,
	pluralize,
	singularize,
} from '@getstrata/core/database/inflection';

describe('database inflection', () => {
	test('singularize handles regular, ies, and sibilant plurals', () => {
		expect(singularize('users')).toBe('user');
		expect(singularize('companies')).toBe('company');
		expect(singularize('statuses')).toBe('status');
		expect(singularize('addresses')).toBe('address');
		expect(singularize('boxes')).toBe('box');
		expect(singularize('quizzes')).toBe('quiz');
		expect(singularize('churches')).toBe('church');
		expect(singularize('dishes')).toBe('dish');
		expect(singularize('class')).toBe('class');
		expect(singularize('role')).toBe('role');
	});

	test('builds foreign keys and alpha-sorted pivot names', () => {
		expect(foreignKeyFromTable('users')).toBe('user_id');
		expect(foreignKeyFromTable('articles')).toBe('article_id');
		expect(pivotTableName('articles', 'tags')).toBe('article_tag');
		expect(pivotTableName('tags', 'articles')).toBe('article_tag');
	});
});

test('shared inflection handles English naming without corrupting singular or plural inputs', () => {
	for (const [one, many] of [
		['person', 'people'],
		['child', 'children'],
		['woman', 'women'],
		['mouse', 'mice'],
		['analysis', 'analyses'],
		['index', 'indices'],
		['status', 'statuses'],
		['bus', 'buses'],
		['quiz', 'quizzes'],
		['category', 'categories'],
		['box', 'boxes'],
		['address', 'addresses'],
		['movie', 'movies'],
		['house', 'houses'],
		['case', 'cases'],
		['fish', 'fish'],
		['sheep', 'sheep'],
		['equipment', 'equipment'],
		['news', 'news'],
		['series', 'series'],
		['species', 'species'],
	] as const) {
		expect(pluralize(one)).toBe(many);
		expect(singularize(many)).toBe(one);
		expect(singularize(one)).toBe(one);
		expect(pluralize(many)).toBe(many);
	}

	expect(pluralize('')).toBe('');
	expect(singularize('')).toBe('');
});

test('compound names inflect only their final component and preserve casing', () => {
	for (const [one, many] of [
		['billing_person', 'billing_people'],
		['staff-child', 'staff-children'],
		['sales person', 'sales people'],
		['SalesPerson', 'SalesPeople'],
		['APIStatus', 'APIStatuses'],
		['BILLING_PERSON', 'BILLING_PEOPLE'],
		['billing_fish', 'billing_fish'],
	] as const) {
		expect(pluralize(one)).toBe(many);
		expect(singularize(many)).toBe(one);
	}

	expect(foreignKeyFromTable('billing_people')).toBe('billing_person_id');
	expect(foreignKeyFromTable('equipment')).toBe('equipment_id');
	expect(pivotTableName('people', 'companies')).toBe('company_person');
	expect(pivotTableName('sales_people', 'fish')).toBe('fish_sales_person');
});

test('Datum uses Data for collection names and preserves data as a mass noun', () => {
	expect(pluralize('Datum')).toBe('Data');
	expect(pluralize('measurement_datum')).toBe('measurement_data');
	expect(singularize('measurement_data')).toBe('measurement_data');
});
