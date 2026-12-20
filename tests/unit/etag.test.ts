import { describe, expect, test } from 'bun:test';

import { defineModel, field } from '@getstrata/core/database/model';
import { PreconditionFailedError } from '@getstrata/core/errors/http';
import { conditionalJsonResponse } from '@getstrata/core/http/conditionalResponse';
import {
	applyConditionalGet,
	assertIfMatch,
	computeEtagFromJson,
	etagFromModel,
	etagFromResource,
	etagValuesMatch,
	ifMatchSatisfied,
	ifNoneMatchSatisfied,
	isEtagEnabled,
} from '@getstrata/core/http/etag';

import { withBoundDatabase } from '../helpers/boundRepositoryHarness';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

class Entry extends defineModel({
	table: 'etag_entries',
	fields: {
		id: field.number(),
		name: field.string(),
		updated_at: field.timestamp(),
		metadata: field.json(),
	},
}) {
	static $timestamps = false;
}

describe('etagFromResource', () => {
	test('uses a strong tag that changes with row content', () => {
		const first = etagFromResource({
			id: 1,
			updated_at: '2026-01-01T00:00:00.000Z',
			created_at: '2025-01-01T00:00:00.000Z',
		});

		const second = etagFromResource({
			id: 1,
			updated_at: '2026-02-01T00:00:00.000Z',
			created_at: '2025-01-01T00:00:00.000Z',
		});

		expect(first).toMatch(/^"/);
		expect(first).not.toBe(second);
	});

	test('uses every represented field even without timestamps', () => {
		const before = { id: 5, title: 'original' };

		const after = { id: 5, title: 'changed' };

		expect(etagFromResource(before)).not.toBe(etagFromResource(after));
	});
});

describe('etagFromModel', () => {
	test('matches etagFromResource for a plain row', () => {
		const versioned = { id: 7, updated_at: new Date('2026-01-01T00:00:00.000Z'), name: 'x' };

		expect(etagFromModel(versioned)).toBe(etagFromResource(versioned));
	});

	test('versioned Model instances reject stale preconditions and keep stable row versions', async () => {
		await withBoundDatabase(
			{
				definition: { default: 'main', connections: { main: UNOPENED_POSTGRES }, models: [Entry] },
				connection: {
					async unsafe() {
						throw new Error('No SQL expected for hydrated records.');
					},
				},
			},
			async (database) => {
				const Model = database.model(Entry);

				const first = Model.hydrate({
					id: 8,
					name: 'draft',
					updated_at: '2026-01-01T00:00:00Z',
					metadata: { b: 9_007_199_254_740_992n, a: 1 },
				});

				const unchanged = Model.hydrate({
					id: 8,
					name: 'draft',
					updated_at: '2026-01-01T00:00:00Z',
					metadata: { a: 1, b: 9_007_199_254_740_992n },
				});

				const second = Model.hydrate({
					id: 8,
					name: 'published',
					updated_at: '2026-01-02T00:00:00Z',
					metadata: { a: 1, b: 9_007_199_254_740_992n },
				});

				const oneMore = Model.hydrate({
					...first.toObject(),
					metadata: { a: 1, b: 9_007_199_254_740_993n },
				});

				const old = etagFromModel(first);

				const fresh = etagFromModel(second);

				expect(etagFromModel(unchanged)).toBe(old);
				expect(etagFromModel(oneMore)).not.toBe(old);
				expect(fresh).not.toBe(old);
				expect(() =>
					assertIfMatch(
						new Request('https://example.test/entries/8', {
							headers: { 'if-match': old },
						}),
						fresh,
						{ required: true },
					),
				).toThrow(PreconditionFailedError);
				expect(
					applyConditionalGet(
						new Request('https://example.test/entries/8', {
							headers: { 'if-none-match': old },
						}),
						new Response('published'),
						fresh,
					).status,
				).toBe(200);
			},
		);
	});
});

describe('computeEtagFromJson', () => {
	test('returns stable weak etags for the same payload', () => {
		const payload = { data: [{ id: 1 }], meta: { page: 1 } };

		expect(computeEtagFromJson(payload)).toBe(computeEtagFromJson(payload));
	});
});

describe('ifNoneMatchSatisfied', () => {
	test('matches quoted etag values', () => {
		const etag = 'W/"abc123"';

		const request = new Request('http://example.test/items/1', {
			headers: { 'if-none-match': etag },
		});

		expect(ifNoneMatchSatisfied(request, etag)).toBe(true);
	});

	test('matches wildcard', () => {
		const request = new Request('http://example.test/items/1', {
			headers: { 'if-none-match': '*' },
		});

		expect(ifNoneMatchSatisfied(request, 'W/"anything"')).toBe(true);
	});
});

describe('ifMatchSatisfied', () => {
	test('returns false when header is absent', () => {
		const request = new Request('http://example.test/items/1');

		expect(ifMatchSatisfied(request, 'W/"abc"')).toBe(false);
	});

	test('accepts a wildcard precondition for an existing representation', () => {
		const request = new Request('https://example.test/entries/8', {
			method: 'PUT',
			headers: { 'if-match': ' * ' },
		});

		const etag = etagFromResource({ id: 8 });

		expect(ifMatchSatisfied(request, etag)).toBe(true);
		expect(() => assertIfMatch(request, etag, { required: true })).not.toThrow();
	});

	test('matches one of several etags', () => {
		const etag = '"match,me"';

		const request = new Request('http://example.test/items/1', {
			headers: { 'if-match': ', W/"other",\t"match,me",' },
		});

		expect(ifMatchSatisfied(request, etag)).toBe(true);
	});

	test.each([
		'W/"match"',
		'w/"match"',
		'"match", *',
		'* , "match"',
		'"match", malformed',
		'"unterminated',
		'',
	])('rejects a weak or invalid comparison %j', (value) => {
		const request = new Request('https://example.test/items/1', { headers: { 'if-match': value } });

		expect(ifMatchSatisfied(request, '"match"')).toBe(false);
		expect(() => assertIfMatch(request, '"match"')).toThrow(PreconditionFailedError);
	});

	test('matches a weak current validator only for If-None-Match and checks wildcard existence', () => {
		const request = new Request('https://example.test/items/1', {
			headers: { 'if-match': '"variant"', 'if-none-match': '"variant"' },
		});

		expect(ifMatchSatisfied(request, 'W/"variant"')).toBe(false);
		expect(ifNoneMatchSatisfied(request, 'W/"variant"')).toBe(true);
		const wildcards = new Request(request, { headers: { 'if-match': '*', 'if-none-match': '*' } });

		expect(ifMatchSatisfied(wildcards, null)).toBe(false);
		expect(ifNoneMatchSatisfied(wildcards, null)).toBe(false);
	});
});

describe('assertIfMatch', () => {
	test('allows missing header by default', () => {
		const request = new Request('http://example.test/items/1');

		expect(() => assertIfMatch(request, 'W/"abc"')).not.toThrow();
	});

	test('throws when etag does not match', () => {
		const request = new Request('http://example.test/items/1', {
			headers: { 'if-match': 'W/"stale"' },
		});

		expect(() => assertIfMatch(request, 'W/"current"')).toThrow(PreconditionFailedError);
	});

	test('requires header when configured', () => {
		const request = new Request('http://example.test/items/1');

		expect(() => assertIfMatch(request, 'W/"current"', { required: true })).toThrow(
			PreconditionFailedError,
		);
	});
});

describe('applyConditionalGet', () => {
	test('passes through an invalid application-owned validator without substituting a row tag', () => {
		const request = new Request('https://example.test/items', {
			headers: { 'if-none-match': '*' },
		});

		const response = Response.json({ id: 1 }, { headers: { etag: 'unquoted' } });

		expect(applyConditionalGet(request, response, '"row"')).toBe(response);
		expect(etagValuesMatch('unquoted', 'unquoted')).toBe(false);
	});

	test('checks the strong If-Match condition before If-None-Match', () => {
		const request = new Request('https://example.test/items', {
			method: 'HEAD',
			headers: { 'if-match': '"stale"', 'if-none-match': 'W/"current"' },
		});

		expect(() => applyConditionalGet(request, new Response('body'), '"current"')).toThrow(
			PreconditionFailedError,
		);
	});

	test('keeps a conditional response when a discarded stream fails cancellation', async () => {
		const response = new Response(
			new ReadableStream({
				cancel() {
					throw new Error('stream is already closed by the application');
				},
			}),
		);

		const request = new Request('https://example.test/items', {
			headers: { 'if-none-match': '*' },
		});

		const unchanged = applyConditionalGet(request, response, '"current"');

		expect(unchanged.status).toBe(304);
		expect(await unchanged.text()).toBe('');
	});

	test.each([201, 202, 204, 206, 301, 302, 307, 400, 404, 409, 422, 500])(
		'retains the response for status %s',
		async (status) => {
			const request = new Request('https://example.test/items', {
				headers: { 'if-none-match': '*' },
			});

			const response = new Response(status === 204 ? null : 'handler body', {
				status,
				headers: { location: '/elsewhere', 'cache-control': 'no-store' },
			});

			expect(applyConditionalGet(request, response, '"row"')).toBe(response);
			expect(await response.text()).toBe(status === 204 ? '' : 'handler body');
		},
	);

	test('preserves application response validators and does not consume streamed content', async () => {
		let pulls = 0;

		let cancelled = false;

		const stream = () =>
			new ReadableStream(
				{
					pull(controller) {
						pulls++;
						controller.enqueue(new TextEncoder().encode('chunk'));
						controller.close();
					},
					cancel() {
						cancelled = true;
					},
				},
				{ highWaterMark: 0 },
			);

		const response = () =>
			new Response(stream(), {
				headers: { etag: 'W/"application"', 'x-application': 'present', 'set-cookie': 'a=1' },
			});

		const full = applyConditionalGet(
			new Request('https://example.test', { headers: { 'if-none-match': '"row"' } }),
			response(),
			'"row"',
		);

		expect(full.status).toBe(200);
		expect(full.headers.get('etag')).toBe('W/"application"');
		expect(pulls).toBe(0);
		expect(await full.text()).toBe('chunk');

		const head = new Request('https://example.test', {
			method: 'HEAD',
			headers: { 'if-none-match': '"application"' },
		});

		const unchanged = applyConditionalGet(head, response(), '"row"');

		expect(unchanged.status).toBe(304);
		expect(unchanged.body).toBeNull();
		expect(unchanged.headers.get('x-application')).toBe('present');
		expect(unchanged.headers.get('set-cookie')).toBe('a=1');
		expect(cancelled).toBe(true);
		expect(pulls).toBe(1);
		expect(
			applyConditionalGet(new Request(head, { headers: {} }), response(), '"row"').body,
		).toBeNull();
	});

	test('carries explicit cache restrictions and HTML type through a conditional response', () => {
		const tag = 'W/"record"';

		const response = () =>
			new Response('body', {
				headers: {
					'Content-Type': 'text/html;charset=UTF-8',
					'Content-Length': '4',
					'Cache-Control': 'private, no-store',
					Vary: 'Accept, Authorization',
				},
			});

		const unchanged = applyConditionalGet(
			new Request('https://example.test', {
				headers: { 'If-None-Match': tag },
			}),
			response(),
			tag,
		);

		expect(unchanged.status).toBe(304);
		expect(unchanged.headers.get('Cache-Control')).toBe('private, no-store');
		expect(unchanged.headers.get('Content-Type')).toBe('text/html;charset=UTF-8');
		expect(unchanged.headers.get('Content-Length')).toBeNull();
		expect(unchanged.headers.get('Vary')).toBe('Accept, Authorization, X-Tenant-Id');

		const changed = applyConditionalGet(new Request('https://example.test'), response(), tag);

		expect(changed.status).toBe(200);
		expect(changed.headers.get('Cache-Control')).toBe('private, no-store');
		expect(changed.headers.get('Vary')).toBe('Accept, Authorization, X-Tenant-Id');
	});

	test('returns 304 when If-None-Match matches', async () => {
		const etag = etagFromResource({ id: 1, updated_at: '2026-01-01T00:00:00.000Z' });

		const request = new Request('http://example.test/items/1', {
			headers: { 'if-none-match': etag },
		});

		const original = Response.json({ id: 1 });

		const response = applyConditionalGet(request, original, etag);

		expect(response.status).toBe(304);
		expect(response.headers.get('etag')).toBe(etag);
		expect(await response.text()).toBe('');
	});

	test('adds ETag header to full responses', () => {
		const etag = etagFromResource({ id: 1, updated_at: '2026-01-01T00:00:00.000Z' });

		const request = new Request('http://example.test/items/1');

		const original = Response.json({ id: 1 });

		const response = applyConditionalGet(request, original, etag);

		expect(response.status).toBe(200);
		expect(response.headers.get('etag')).toBe(etag);
	});
});

test('conditional JSON hashes the serialized representation once and preserves response policy', async () => {
	let serializations = 0;

	const data = { toJSON: () => ({ value: ++serializations }) };

	const policy = { etagEnabled: true };

	const request = new Request('https://example.test/orders/1');

	const response = conditionalJsonResponse(request, data, policy, {
		headers: { 'cache-control': 'private, no-store', vary: 'Accept' },
	});

	expect(await response.json()).toEqual({ value: 1 });
	expect(serializations).toBe(1);
	expect(response.headers.get('etag')).toBe(computeEtagFromJson({ value: 1 }));
	expect(response.headers.get('cache-control')).toBe('private, no-store');
	expect(response.headers.get('vary')).toBe('Accept, Authorization, X-Tenant-Id');

	const matching = new Request(request, { headers: { 'if-none-match': '*' } });

	const conflict = conditionalJsonResponse(matching, { error: 'conflict' }, policy, {
		status: 409,
	});

	expect(conflict.status).toBe(409);
	expect(await conflict.json()).toEqual({ error: 'conflict' });
});

test('conditional JSON rejects missing policy and values without a JSON representation', () => {
	const request = new Request('https://example.test/items/1');

	expect(() => conditionalJsonResponse(request, {}, undefined as never)).toThrow(
		'explicit etagEnabled boolean',
	);
	expect(() => conditionalJsonResponse(request, undefined, { etagEnabled: true })).toThrow(
		TypeError,
	);
});

test('explicit conditional GET policy bypasses later ambient feature changes', () => {
	const previous = process.env.FEATURE_ETAG;

	try {
		const request = new Request('https://etag.example.test', {
			headers: { 'if-none-match': 'W/"owned"' },
		});

		process.env.FEATURE_ETAG = 'false';
		expect(
			applyConditionalGet(request, Response.json({ id: 1 }), 'W/"owned"', { etagEnabled: true })
				.status,
		).toBe(304);
		process.env.FEATURE_ETAG = 'true';
		const unchanged = Response.json({ id: 1 });

		expect(applyConditionalGet(request, unchanged, 'W/"owned"', { etagEnabled: false })).toBe(
			unchanged,
		);
	} finally {
		if (previous === undefined) {
			delete process.env.FEATURE_ETAG;
		} else {
			process.env.FEATURE_ETAG = previous;
		}
	}
});

test('omitted conditional GET policy uses a stable default while entrypoints capture explicit settings', () => {
	const previous = process.env.FEATURE_ETAG;

	try {
		process.env.FEATURE_ETAG = 'false';
		const disabled = Object.freeze({ etagEnabled: isEtagEnabled(process.env.FEATURE_ETAG) });

		const request = new Request('https://etag.example.test', {
			headers: { 'if-none-match': 'W/"owned"' },
		});

		expect(isEtagEnabled()).toBe(true);
		expect(applyConditionalGet(request, Response.json({ id: 1 }), 'W/"owned"').status).toBe(304);
		process.env.FEATURE_ETAG = 'true';
		expect(isEtagEnabled()).toBe(true);
		expect(applyConditionalGet(request, Response.json({ id: 1 }), 'W/"owned"').status).toBe(304);
		const original = Response.json({ id: 1 });

		expect(applyConditionalGet(request, original, 'W/"owned"', disabled)).toBe(original);
		expect(isEtagEnabled('true')).toBe(true);
		expect(isEtagEnabled('false')).toBe(false);
	} finally {
		if (previous === undefined) {
			delete process.env.FEATURE_ETAG;
		} else {
			process.env.FEATURE_ETAG = previous;
		}
	}
});
