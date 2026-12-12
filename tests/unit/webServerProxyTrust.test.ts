import { describe, expect, test } from 'bun:test';

import { createWebServer } from '@getstrata/bootstrap/web/server';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';

function observedMeta() {
	const { ipAddress, peerAddress, forwardedHostTrusted } = currentRequestMeta();

	return Response.json({ ipAddress, peerAddress, forwardedHostTrusted });
}

async function observe(env: Record<string, string>, path: '/route' | '/fallback') {
	const server = createWebServer({
		port: 0,
		env,
		native: { hostname: '127.0.0.1' },
		routes: { '/route': { GET: observedMeta } },
		handle: observedMeta,
	});

	try {
		const response = await fetch(new URL(path, server.url), {
			headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9', 'x-real-ip': '6.6.6.7' },
		});

		return await response.json();
	} finally {
		await server.stop(true);
	}
}

describe('web server proxy trust', () => {
	for (const path of ['/route', '/fallback'] as const) {
		test(`${path}: without trusted proxies the client is the socket peer`, async () => {
			expect(await observe({}, path)).toEqual({
				ipAddress: '127.0.0.1',
				peerAddress: '127.0.0.1',
				forwardedHostTrusted: false,
			});
		});

		test(`${path}: a listed peer's X-Forwarded-For names the client`, async () => {
			// Client addresses alone: the proxy's X-Forwarded-Host is not believed.
			expect(await observe({ TRUSTED_PROXIES: '127.0.0.0/8' }, path)).toEqual({
				ipAddress: '203.0.113.9',
				peerAddress: '127.0.0.1',
				forwardedHostTrusted: false,
			});
		});

		test(`${path}: TRUST_FORWARDED_HOST lets a listed peer name the host`, async () => {
			expect(
				await observe({ TRUSTED_PROXIES: '127.0.0.0/8', TRUST_FORWARDED_HOST: 'true' }, path),
			).toEqual({
				ipAddress: '203.0.113.9',
				peerAddress: '127.0.0.1',
				forwardedHostTrusted: true,
			});
		});

		test(`${path}: hop mode resolves the client but never trusts the peer for hosts`, async () => {
			expect(await observe({ TRUSTED_PROXY_HOPS: '2' }, path)).toEqual({
				ipAddress: '6.6.6.6',
				peerAddress: '127.0.0.1',
				forwardedHostTrusted: false,
			});
		});
	}

	test('the removed TRUST_FORWARDED_FOR stops the server before it binds', () => {
		expect(() =>
			createWebServer({ port: 0, env: { TRUST_FORWARDED_FOR: 'true' }, routes: {} }),
		).toThrow('TRUST_FORWARDED_FOR was removed');
	});
});
