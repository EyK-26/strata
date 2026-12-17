import { describe, expect, test } from 'bun:test';

import { BadRequestError } from '@getstrata/core/errors/http';
import {
	buildPaginationMeta,
	paginatedResponse,
	parsePaginationQuery,
} from '@getstrata/core/http/pagination';

describe('parsePaginationQuery', () => {
	test('defaults page and per_page when query params are omitted', () => {
		expect(parsePaginationQuery()).toEqual({ page: 1, perPage: 15 });
	});

	test('parses page and per_page from the request URL', () => {
		const request = new Request('http://example.test/organizations?page=2&per_page=10');

		expect(parsePaginationQuery(request)).toEqual({ page: 2, perPage: 10 });
	});

	test('rejects invalid page values', () => {
		const request = new Request('http://example.test/organizations?page=0');

		expect(() => parsePaginationQuery(request)).toThrow(
			'Invalid query parameter "page". Expected a positive integer.',
		);
	});

	test.each([
		['page', '1e3'],
		['page', '12abc'],
		['page', '-1'],
		['page', '+2'],
		['page', '2.0'],
		['page', ' 2'],
		['page', '0x10'],
		['page', '99999999999999999999'],
		['per_page', '15abc'],
		['per_page', '1e1'],
	])('rejects %s=%p with a 400 instead of reading a prefix', (name, value) => {
		const request = new Request(
			`http://example.test/organizations?${name}=${encodeURIComponent(value)}`,
		);

		expect(() => parsePaginationQuery(request)).toThrow(
			new BadRequestError(`Invalid query parameter "${name}". Expected a positive integer.`),
		);
	});

	test('rejects a page whose offset the repository cannot compute with a 400', () => {
		const largest = new Request(
			`http://example.test/organizations?page=${Number.MAX_SAFE_INTEGER}&per_page=1`,
		);

		expect(parsePaginationQuery(largest)).toEqual({ page: Number.MAX_SAFE_INTEGER, perPage: 1 });

		for (const query of [`page=${Number.MAX_SAFE_INTEGER}`, `page=${2 ** 50}&per_page=100`]) {
			expect(() =>
				parsePaginationQuery(new Request(`http://example.test/organizations?${query}`)),
			).toThrow(new BadRequestError('Invalid query parameter "page". The page is out of range.'));
		}
	});

	test('accepts digits with leading zeros', () => {
		const request = new Request('http://example.test/organizations?page=007&per_page=010');

		expect(parsePaginationQuery(request)).toEqual({ page: 7, perPage: 10 });
	});

	test('rejects per_page above the configured maximum', () => {
		const request = new Request('http://example.test/organizations?per_page=500');

		expect(() => parsePaginationQuery(request)).toThrow(
			'Invalid query parameter "per_page". Maximum allowed value is 100.',
		);
	});
});

describe('buildPaginationMeta', () => {
	test('computes last_page from total and per_page', () => {
		expect(buildPaginationMeta({ page: 2, perPage: 10, total: 25 })).toEqual({
			page: 2,
			per_page: 10,
			total: 25,
			last_page: 3,
		});
	});

	test('never returns last_page below 1 even when total is zero', () => {
		expect(buildPaginationMeta({ page: 1, perPage: 15, total: 0 })).toEqual({
			page: 1,
			per_page: 15,
			total: 0,
			last_page: 1,
		});
	});
});

describe('paginatedResponse', () => {
	test('returns a data/meta JSON payload', async () => {
		const response = paginatedResponse(
			[{ id: 1 }],
			buildPaginationMeta({ page: 1, perPage: 15, total: 1 }),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			data: [{ id: 1 }],
			meta: {
				page: 1,
				per_page: 15,
				total: 1,
				last_page: 1,
			},
		});
	});
});
