import assert from 'node:assert/strict';

import { loadGeneratedApp } from './generated-app.ts';

const before = process.memoryUsage().rss;

const start = performance.now();

const { boot: bootGenerated } = await loadGeneratedApp(process.cwd());

const imported = performance.now();

const app = await bootGenerated({
	mode: 'http',
	migrate: false,
	server: { port: 0, native: { hostname: '127.0.0.1' } },
});

const ready = performance.now();

const rss = process.memoryUsage().rss;

try {
	const origin = app.server.url.origin;

	async function request(path: string, etag?: string) {
		const response = await fetch(origin + path, {
			headers: etag ? { 'if-none-match': etag } : {},
			signal: AbortSignal.timeout(10000),
		});

		assert.equal(response.status, etag ? 304 : 200);

		return { text: await response.text(), etag: response.headers.get('etag') };
	}

	const first = await request('/');

	const rendered = performance.now();

	assert.match(first.text, /<!doctype html>/i);
	const second = await request('/');

	const warm = performance.now();

	assert.match(second.text, /<!doctype html>/i);
	const css = await request('/assets/site.css');

	const delivered = performance.now();

	assert.ok(css.text.length && css.etag);
	const revalidated = await request('/assets/site.css', css.etag);

	assert.equal(revalidated.text, '');
	console.log(
		'BENCH ' +
			JSON.stringify({
				importMs: imported - start,
				bootstrapMs: ready - imported,
				rssBytes: rss,
				rssGrowthBytes: rss - before,
				firstPageMs: rendered - ready,
				warmPageMs: warm - rendered,
				cssMs: delivered - warm,
				css304Ms: performance.now() - delivered,
				cssBytes: Buffer.byteLength(css.text),
				pageBytes: Buffer.byteLength(first.text),
				scripts: (first.text.match(/<script\b/gi) ?? []).length,
			}),
	);
} finally {
	assert.equal((await app.application.stop({ reason: 'Benchmark complete' })).successful, true);
}
