import { describe, expect, test } from 'bun:test';

import { Policy, PolicyGate } from '#core/auth/policy';
import { NotFoundError } from '#core/errors/http';

import { bindTestRecord } from '../helpers/boundRecord';
import { byKey } from '../helpers/recordFinders';

class PublicForumPolicy extends Policy {
	override view() {
		return true;
	}
}

describe('bindRecord by a string key', () => {
	test('resolves string route keys and authorizes before handling', async () => {
		const gate = new PolicyGate();

		gate.register('forum', new PublicForumPolicy());

		const ports = {
			auth: { resolve: async () => null },
			authorize: gate.authorizeRecord.bind(gate),
			etagEnabled: true,
		};

		const handler = bindTestRecord(
			{
				param: 'slug',
				find: byKey(async (slug) => ({ slug })),
				authorization: { resource: 'forum', action: 'view' },
			},
			async (_request, model) => Response.json(model),
			ports,
		);

		const request = new Request('http://localhost/forum/general/welcome') as Request & {
			params: { slug: string };
		};

		request.params = { slug: 'welcome' };

		const response = await handler(request);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ slug: 'welcome' });
		expect(response.headers.get('etag')).toBeNull();
	});

	test('throws NotFoundError when the resolver returns null', async () => {
		const gate = new PolicyGate();

		gate.register('forum', new PublicForumPolicy());

		const ports = {
			auth: { resolve: async () => null },
			authorize: gate.authorizeRecord.bind(gate),
			etagEnabled: true,
		};

		const handler = bindTestRecord(
			{
				param: 'slug',
				find: byKey(async () => null),
				authorization: { resource: 'forum', action: 'view' },
			},
			async () => Response.json({ ok: true }),
			ports,
		);

		const request = new Request('http://localhost/forum/general/missing') as Request & {
			params: { slug: string };
		};

		request.params = { slug: 'missing' };

		await expect(handler(request)).rejects.toThrow(NotFoundError);
	});

	test('does not ETag HTML document responses by default', async () => {
		const gate = new PolicyGate();

		gate.register('forum', new PublicForumPolicy());

		const ports = {
			auth: { resolve: async () => null },
			authorize: gate.authorizeRecord.bind(gate),
			etagEnabled: true,
		};

		const handler = bindTestRecord(
			{
				param: 'slug',
				find: byKey(async (slug) => ({ category: 'general', slug })),
				authorization: { resource: 'forum', action: 'view' },
			},
			async (_request, model) =>
				new Response(`<html>${model.slug}</html>`, {
					headers: { 'content-type': 'text/html; charset=utf-8' },
				}),
			ports,
		);

		const request = new Request('http://localhost/forum/general/welcome') as Request & {
			params: { slug: string };
		};

		request.params = { slug: 'welcome' };

		const response = await handler(request);

		expect(response.status).toBe(200);
		expect(response.headers.get('etag')).toBeNull();
	});
});
