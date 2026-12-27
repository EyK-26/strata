import { describe, expect, test } from 'bun:test';

import { BadRequestError } from '#core/errors/http';
import { buildPaginationMeta, parsePaginationQuery } from '#core/http/pagination';
import { paginated } from '#core/pagination';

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

	test('returns 400 for pages whose offset exceeds the safe integer range', () => {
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

describe('the links of a page', () => {
	const page = (number: number, total = 5) =>
		paginated([], buildPaginationMeta({ page: number, perPage: 2, total }));

	const url = 'http://acme.test/products?q=a%20b&tag=x&tag=y&per_page=2';

	const to = (number: number) => `/products?q=a+b&tag=x&tag=y&per_page=2&page=${number}`;

	test('are paths with the rest of the query, up to the ends of the list', () => {
		expect(page(1).links(url)).toEqual({ previous: null, next: to(2), last: null });
		expect(page(2).links(url)).toEqual({ previous: to(1), next: to(3), last: null });
		expect(page(3).links(url)).toEqual({ previous: to(2), next: null, last: null });
		expect(page(1, 0).links(url)).toEqual({ previous: null, next: null, last: null });
		expect(page(2).links('/products')).toMatchObject({ next: '/products?page=3' });
	});

	test('lead from past the end to the last page', () => {
		expect(page(9).links(url)).toEqual({ previous: null, next: null, last: to(3) });
	});

	test('encode their values and stay on the host of the application', () => {
		expect(page(1).links('http://acme.test//other.test/x?q="<b>')).toEqual({
			previous: null,
			next: '/other.test/x?q=%22%3Cb%3E&page=2',
			last: null,
		});
		expect(page(1).links('http://acme.test/\\\\other.test')).toMatchObject({
			next: '/other.test?page=2',
		});
	});

	test('the page itself is plain data: its items and counts', () => {
		const result = page(1, 0);

		expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
		expect(Object.keys(result)).toEqual(['data', 'meta']);
		expect(JSON.parse(JSON.stringify(result))).toEqual({
			data: [],
			meta: { page: 1, per_page: 2, total: 0, last_page: 1 },
		});
	});
});
