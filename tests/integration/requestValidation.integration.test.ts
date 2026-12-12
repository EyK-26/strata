import { expect, test } from 'bun:test';

import { parseFormBody as parseBootstrapForm } from '@getstrata/bootstrap/web/forms';
import { createWebServer } from '@getstrata/bootstrap/web/server';
import { parseFormBody } from '@getstrata/core/http/parseFormBody';
import { withErrorHandling } from '@getstrata/core/http/response';
import { readRequiredPositiveInt } from '@getstrata/core/http/validation';
import { WebFormRequest } from '@getstrata/core/http/webFormRequest';
import {
	enumRule,
	integerRange,
	minLength,
	positiveIntegerRule,
	required,
	stringRule,
	validateObject,
} from '@getstrata/core/validation/rules';

function parseWidget(payload: unknown) {
	return validateObject(payload, {
		name: [required(), stringRule(), minLength(2)],
		quantity: [required(), positiveIntegerRule()],
		status: [required(), enumRule(['draft', 'active'])],
		page: [integerRange(1, 10)],
	});
}

class WidgetRequest extends WebFormRequest<ReturnType<typeof parseWidget>> {
	protected parse(payload: unknown) {
		return parseWidget(payload);
	}
}

test('native HTTP parses and coerces input with consistent validation errors', async () => {
	let accepted = 0;

	const validator = new WidgetRequest();

	const handle = withErrorHandling(
		async (request: Request) => {
			const path = new URL(request.url).pathname;

			if (path === '/bootstrap') {
				const { fields, files } = await parseBootstrapForm(request);

				return Response.json({ fields, files: Object.keys(files) });
			}

			if (path === '/core') {
				return Response.json(await parseFormBody(request));
			}

			if (path === '/reader') {
				return Response.json({
					quantity: readRequiredPositiveInt({ quantity: 'bad' }, 'quantity'),
				});
			}

			const result = await validator.validate(request);

			accepted++;

			return Response.json(result);
		},
		{ enabled: true },
	);

	const server = createWebServer({
		port: 0,
		native: { hostname: '127.0.0.1' },
		handle,
	});

	const submit = (
		body: NonNullable<RequestInit['body']>,
		contentType?: string,
		path = '/widget',
		accept = 'application/json',
	) =>
		fetch(new URL(path, server.url), {
			method: 'POST',
			headers: { accept, ...(contentType ? { 'content-type': contentType } : {}) },
			body,
			signal: AbortSignal.timeout(3000),
		});

	try {
		const form = await submit(
			'name=++Relay++&quantity=%2B02&status=active&page=3&ignored=drop',
			'application/x-www-form-urlencoded; charset=utf-8',
		);

		expect(form.status).toBe(200);
		expect(await form.json()).toEqual({ name: 'Relay', quantity: 2, status: 'active', page: 3 });

		const json = await submit(
			JSON.stringify({ name: 'Widget', quantity: 4, status: 'draft' }),
			'application/problem+json',
		);

		expect(json.status).toBe(200);
		expect(await json.json()).toEqual({ name: 'Widget', quantity: 4, status: 'draft' });

		const multipart = new FormData();

		multipart.set('name', 'Multipart');
		multipart.set('quantity', '5');
		multipart.set('status', 'active');
		const uploaded = await submit(multipart);

		expect(uploaded.status).toBe(200);
		expect(await uploaded.json()).toEqual({ name: 'Multipart', quantity: 5, status: 'active' });

		const invalid = await submit(
			JSON.stringify({ name: '', quantity: '2oops', status: 'removed' }),
			'application/json',
		);

		expect(invalid.status).toBe(422);
		expect(await invalid.json()).toMatchObject({
			details: {
				name: ['"name" is required.', '"name" must be at least 2 characters.'],
				quantity: ['"quantity" must be a positive integer.'],
				status: ['"status" must be one of: draft, active.'],
			},
		});

		const html = await submit(
			'name=x&quantity=0&status=draft',
			'application/x-www-form-urlencoded',
			'/widget',
			'text/html',
		);

		expect(html.status).toBe(422);
		expect(html.headers.get('content-type')).toContain('text/html');
		expect(await html.text()).toContain('quantity');
		const reader = await submit('{}', 'application/json', '/reader');

		expect(reader.status).toBe(422);
		expect(await reader.json()).toEqual({
			error: '"quantity" is required and must be a positive integer.',
		});

		for (const path of ['/core', '/bootstrap']) {
			const malformedEscape = await submit(
				'name=100%25+done&stray=%&unicode=%E0%A4%A&bad=%GG&flag',
				'application/x-www-form-urlencoded',
				path,
			);

			const expected = {
				name: '100% done',
				stray: '%',
				unicode: new URLSearchParams('unicode=%E0%A4%A').get('unicode'),
				bad: '%GG',
				flag: '',
			};

			expect(malformedEscape.status).toBe(200);
			expect(await malformedEscape.json()).toEqual(
				path === '/core' ? expected : { fields: expected, files: [] },
			);

			const malformedMultipart = await submit('broken', 'multipart/form-data', path);

			expect(malformedMultipart.status).toBe(400);
			expect(await malformedMultipart.json()).toEqual({
				error: 'Request body must be valid form data.',
			});
		}

		const malformedJson = await submit('{', 'application/json');

		expect(malformedJson.status).toBe(400);
		const notObject = await submit('[]', 'application/json');

		expect(notObject.status).toBe(422);
		expect(accepted).toBe(3);
	} finally {
		await server.stop(true);
	}
});
