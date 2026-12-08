import { describe, expect, test } from 'bun:test';

import { BadRequestError } from '@getstrata/core/errors/http';
import {
	expectObject,
	parseOptionalBooleanQueryParam,
	parseOptionalEnumQueryParam,
	parseOptionalPositiveIntQueryParam,
	readOptionalEnum,
} from '@getstrata/core/http/validation';

describe('optional query parameters', () => {
	test('blank values are treated as absent', () => {
		const params = new URLSearchParams('page=%20&enabled=&status=%20');

		expect(parseOptionalPositiveIntQueryParam(params, 'page')).toBeUndefined();
		expect(parseOptionalBooleanQueryParam(params, 'enabled')).toBeUndefined();
		expect(parseOptionalBooleanQueryParam(params, 'missing')).toBeUndefined();
		expect(parseOptionalEnumQueryParam(params, 'status', ['draft'])).toBeUndefined();
		expect(parseOptionalEnumQueryParam(params, 'missing', ['draft'])).toBeUndefined();
	});

	test('parses every accepted boolean spelling case-insensitively', () => {
		const parse = (value: string) =>
			parseOptionalBooleanQueryParam(new URLSearchParams({ flag: value }), 'flag');

		expect(['true', 'TRUE', '1'].map(parse)).toEqual([true, true, true]);
		expect(['false', 'False', '0'].map(parse)).toEqual([false, false, false]);
		expect(() => parse('yes')).toThrow('Invalid query parameter "flag". Expected a boolean.');
	});

	test('returns allowed enum values and positive integers', () => {
		const params = new URLSearchParams('status=active&page=3');

		expect(parseOptionalEnumQueryParam(params, 'status', ['draft', 'active'])).toBe('active');
		expect(parseOptionalPositiveIntQueryParam(params, 'page')).toBe(3);
		expect(() => parseOptionalEnumQueryParam(params, 'status', ['draft'])).toThrow(
			'Invalid query parameter "status". Expected one of: draft.',
		);
	});
});

describe('expectObject', () => {
	test('returns plain objects unchanged and names the label in errors', () => {
		const payload = { name: 'Ada' };

		expect(expectObject(payload)).toBe(payload);
		expect(() => expectObject([], 'filters')).toThrow(
			new BadRequestError('filters must be a JSON object.'),
		);
		expect(() => expectObject(null)).toThrow('request body must be a JSON object.');
	});
});

describe('readOptionalEnum', () => {
	test('validates a present value and treats explicit undefined as absent', () => {
		expect(readOptionalEnum({ status: ' active ' }, 'status', ['draft', 'active'])).toBe('active');
		expect(readOptionalEnum({ status: undefined }, 'status', ['draft'])).toBeUndefined();
		expect(() => readOptionalEnum({ status: 'archived' }, 'status', ['draft', 'active'])).toThrow(
			'"status" must be one of: draft, active.',
		);
	});
});
