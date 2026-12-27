import { describe, expect, test } from 'bun:test';

import { recordPage } from '../../../src/bootstrap/react/assertPage';
import { TestResponse } from '../../../src/bootstrap/testing/response';

function response(
	body: unknown,
	init: ResponseInit = {},
	errors: readonly string[] = [],
): TestResponse {
	const text = typeof body === 'string' ? body : JSON.stringify(body);

	const real = new Response(text, init);

	return new TestResponse(
		{ method: 'POST', path: '/things', actor: 'guest' },
		real,
		new TextEncoder().encode(text),
		errors,
	);
}

describe('TestResponse', () => {
	test('text and the number of items are asserted', () => {
		const listed = response({ data: [{ id: 1 }, { id: 2 }] });

		listed.assertSee('"id":2').assertJsonCount(2, 'data');
		response([1]).assertJsonCount(1);
		expect(() => listed.assertSee('"id":3')).toThrow('a body with "id":3');
		expect(() => listed.assertJsonCount(3, 'data')).toThrow('3 items at "data", not 2');
		expect(() => listed.assertJsonCount(1, 'meta.links')).toThrow('where there is no array');
		expect(() => listed.assertJsonCount(1)).toThrow('Expected 1 items, where there is no array');
	});

	test('a page is asserted by its component and exact props', () => {
		function Edit(_props: { id: number }) {}

		recordPage('<html>edit 7</html>', { component: Edit, data: { id: 7 } });
		const page = response('<html>edit 7</html>');

		expect(page.assertPage(Edit, { id: 7 })).toBe(page);
		expect(() => page.assertPage(Edit, { id: 8 })).toThrow('Expected the page Edit');
		expect(() => response('<p>no page</p>').assertPage(Edit, { id: 7 })).toThrow(
			'not a page that view() rendered',
		);
	});

	test('statuses are asserted and a failure shows the request, the body and server errors', () => {
		const statuses = [
			['assertOk', 200],
			['assertCreated', 201],
			['assertUnauthorized', 401],
			['assertForbidden', 403],
			['assertNotFound', 404],
		] as const;

		for (const [assertion, status] of statuses) {
			expect(response('{}', { status })[assertion]().status).toBe(status);
			expect(() => response('{}', { status: 418 })[assertion]()).toThrow(
				`Expected status ${status}; got 418 from POST /things (guest)\n  body: {}`,
			);
		}

		expect(() => response('', { status: 200 }).assertNoContent()).toThrow('status 204');
		expect(() => response('x', { status: 500 }, ['Error: boom']).assertOk()).toThrow(
			'body: x\n  server: Error: boom',
		);
	});

	test('assertJson takes a subset, assertExactJson and assertJsonPath the value', () => {
		const answered = response({ data: [{ id: 1, name: 'a', tags: ['x'] }], total: 1 });

		answered
			.assertJson({ data: [{ id: 1, tags: ['x'] }] })
			.assertJsonPath('data.0.name', 'a')
			.assertExactJson({ data: [{ id: 1, name: 'a', tags: ['x'] }], total: 1 });

		for (const other of [
			{ data: [] },
			{ data: {} },
			{ total: { a: 1 } },
			{ total: 2 },
			{ missing: undefined },
		]) {
			expect(() => answered.assertJson(other)).toThrow('Expected JSON with');
		}

		expect(() => answered.assertExactJson({ total: 1 })).toThrow('exactly the JSON');
		expect(() => answered.assertJsonPath('data.1.name', 'a')).toThrow('a value at "data.1.name"');
		expect(() => answered.assertJsonPath('total.deeper', 1)).toThrow('a value at');
		expect(() => answered.assertJsonPath('total', 2)).toThrow('2 at "total", not 1');
		expect(() => response('<html>').json).toThrow('the body to be JSON');
	});

	test('assertInvalid needs a 422 that names every field', () => {
		const refused = response({ details: { name: ['required'], note: [] } }, { status: 422 });

		refused.assertInvalid('name');
		expect(() => refused.assertInvalid('name', 'note')).toThrow('"name" and "note"');
		expect(() => response('{}', { status: 422 }).assertInvalid('name')).toThrow('"name"');
		expect(() => response('{}', { status: 200 }).assertInvalid('name')).toThrow('got 200');

		const page = response('<html>', {
			status: 422,
			headers: { 'content-type': 'text/html; charset=utf-8' },
		});

		expect(() => page.assertInvalid('name')).toThrow(
			'send a web form as FormData or URLSearchParams',
		);
	});

	test('redirects, headers and cookies', () => {
		const moved = response('', {
			status: 302,
			headers: [
				['location', '/login'],
				['set-cookie', 'a=hello%20there; Path=/'],
				['set-cookie', 'b=2'],
			],
		});

		moved
			.assertRedirect()
			.assertRedirect('/login')
			.assertHeader('location')
			.assertHeader('location', '/login')
			.assertCookie('a', 'hello there')
			.assertCookie('b');
		expect(() => moved.assertRedirect('/')).toThrow('a redirect to /, not to /login');
		expect(() => response('').assertRedirect()).toThrow('Expected a redirect;');
		expect(() => moved.assertHeader('etag')).toThrow('the header etag;');
		expect(() => moved.assertHeader('location', '/')).toThrow('location: /, not /login');
		expect(() => moved.assertCookie('b', '3')).toThrow('the cookie b=3, not 2');
		expect(() => moved.assertCookie('c')).toThrow('the cookie c');
	});
});
