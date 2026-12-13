import { describe, expect, test } from 'bun:test';

import { BadRequestError, PayloadTooLargeError } from '@getstrata/core/errors/http';
import { formDataToRecord, parseFormBody } from '@getstrata/core/http/parseFormBody';

describe('parseFormBody', () => {
	test('rejects requests without a form content type', async () => {
		const request = new Request('http://example.test/widgets', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'Relay' }),
		});

		await expect(parseFormBody(request)).rejects.toThrow(BadRequestError);
		await expect(parseFormBody(request)).rejects.toThrow('Expected a form submission.');
	});

	test('parses urlencoded form bodies', async () => {
		const request = new Request('http://example.test/widgets', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: 'name=Relay&status=active',
		});

		await expect(parseFormBody(request)).resolves.toEqual({
			name: 'Relay',
			status: 'active',
		});
	});

	test('parses multipart form bodies', async () => {
		const formData = new FormData();

		formData.set('name', 'Relay');
		formData.set('status', 'active');

		const request = new Request('http://example.test/widgets', {
			method: 'POST',
			body: formData,
		});

		await expect(parseFormBody(request)).resolves.toEqual({
			name: 'Relay',
			status: 'active',
		});
	});

	test('treats missing content type as invalid', async () => {
		const request = new Request('http://example.test/widgets', {
			method: 'POST',
			body: 'name=Relay',
		});

		await expect(parseFormBody(request)).rejects.toThrow(BadRequestError);
	});
});

describe('formDataToRecord', () => {
	test('keeps string values and ignores non-string entries', () => {
		const formData = {
			entries(): Iterable<[string, unknown]> {
				return [
					['name', 'Relay'],
					['avatar', new Blob(['image'])],
					['count', 42],
				];
			},
		};

		expect(formDataToRecord(formData)).toEqual({ name: 'Relay' });
	});
});

test('native form decoding safely handles malformed escapes and exact media types', async () => {
	const form = (body: string, type = 'application/x-www-form-urlencoded') =>
		new Request('http://example.test', {
			method: 'POST',
			headers: { 'content-type': type },
			body,
		});

	expect(await parseFormBody(form('name=100%25+done&stray=%&flag'))).toEqual({
		name: '100% done',
		stray: '%',
		flag: '',
	});
	expect(await parseFormBody(form('__proto__=text'))).toEqual(
		Object.fromEntries([['__proto__', 'text']]),
	);
	await expect(parseFormBody(form('broken', 'multipart/form-data'))).rejects.toThrow(
		new BadRequestError('Request body must be valid form data.'),
	);
	await expect(
		parseFormBody(form('name=x', 'text/plain; note=application/x-www-form-urlencoded')),
	).rejects.toThrow(new BadRequestError('Expected a form submission.'));
});

test('native stream failures retain an existing HTTP admission error', async () => {
	const error = new PayloadTooLargeError();

	const body = new ReadableStream({
		start(controller) {
			controller.error(error);
		},
	});

	await expect(
		parseFormBody(
			new Request('http://example.test', {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body,
			}),
		),
	).rejects.toBe(error);
});
