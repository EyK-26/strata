import { describe, expect, test } from 'bun:test';

import { FormRequest } from '#core/http/formRequest';
import {
	buildRequestCacheKey,
	getQueryParams,
	parseJsonBody,
	parsePositiveIntParam,
} from '#core/http/validation';
import { rule } from '#core/validation/rules';

describe('getQueryParams', () => {
	test('returns empty params when request is omitted', () => {
		expect([...getQueryParams().entries()]).toEqual([]);
	});

	test('returns search params from the request url', () => {
		const request = new Request('http://example.test/widgets?page=2');

		expect(getQueryParams(request).get('page')).toBe('2');
	});
});

describe('buildRequestCacheKey', () => {
	test('falls back to the provided path when request is omitted', () => {
		expect(buildRequestCacheKey('/projects')).toBe('/projects');
	});
});

describe('parseJsonBody', () => {
	test('rejects invalid JSON payloads', async () => {
		const request = new Request('http://example.test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{',
		});

		await expect(parseJsonBody(request, (payload) => payload)).rejects.toThrow(
			'Request body must be valid JSON.',
		);
	});

	test('rejects invalid UTF-8 before parsing JSON', async () => {
		const request = new Request('http://example.test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: new Uint8Array([34, 255, 34]),
		});

		await expect(parseJsonBody(request, (payload) => payload)).rejects.toThrow(
			'Request body must be valid JSON.',
		);
	});

	test('returns 415 for an explicit unsupported media type', async () => {
		const request = new Request('http://example.test', {
			method: 'POST',
			headers: { 'content-type': 'text/plain' },
			body: '{}',
		});

		await expect(parseJsonBody(request, (payload) => payload)).rejects.toMatchObject({
			status: 415,
			message: 'Content-Type must identify a JSON body.',
		});
	});

	test('a form request that reads JSON names the class that reads a form', async () => {
		class Title extends FormRequest.rules({ title: [rule.string()] }) {}

		const request = new Request('http://example.test', {
			method: 'POST',
			body: new URLSearchParams({ title: 'a' }),
		});

		await expect(new Title().validate(request)).rejects.toMatchObject({
			status: 415,
			message: 'Content-Type must identify a JSON body. To read a form, extend WebFormRequest.',
		});
	});
});

describe('parsePositiveIntParam', () => {
	test('parses positive integer route params', () => {
		expect(parsePositiveIntParam('12', 'widget id')).toBe(12);
	});

	test('rejects invalid route params', () => {
		expect(() => parsePositiveIntParam('0', 'widget id')).toThrow(
			'Invalid widget id. Expected a positive integer.',
		);
	});
});
