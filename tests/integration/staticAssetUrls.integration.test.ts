import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { createWebServer } from '#bootstrap/web/server';

const filenames = [
	'café report.txt',
	'100%.txt',
	'literal%20.txt',
	'literal .txt',
	'literal%2Fname.txt',
	'%2e%2e%2fprivate.txt',
	'hash#query?.txt',
	' padded.txt ',
	'a+b.txt',
];

const files = filenames.map((name, index) => ({
	name,
	contents: `fixture ${index}: Žluťoučký kůň — ${name}`,
}));

test('public files resolve encoded asset names without changing admission or traversal denial', async () => {
	const owned = await mkdtemp(join(tmpdir(), 'strata-asset-url-'));

	const publicDir = join(owned, 'public');

	const directory = join(publicDir, 'assets');

	const prefix = '/assets';

	await mkdir(directory, { recursive: true });
	await writeFile(join(publicDir, 'index.html'), '<!doctype html><p>Private document</p>');
	await mkdir(join(publicDir, 'api'), { recursive: true });
	await writeFile(join(publicDir, 'api/users'), 'asset named like an API path');
	await writeFile(join(publicDir, 'users'), 'asset outside the asset namespace');
	const privateFile = join(owned, 'outside.txt');

	await writeFile(privateFile, 'private fixture outside the document root');
	for (const { name, contents } of files) {
		await writeFile(join(directory, name), contents);
	}

	const calls: string[] = [];

	const server = createWebServer({
		port: 0,
		native: { hostname: '127.0.0.1', development: false },
		publicDir,
		onRequest(request) {
			calls.push(request.method);

			if (request.headers.has('x-deny')) {
				return new Response('denied', { status: 403 });
			}
		},
	});

	try {
		for (const { name, contents } of files) {
			const url = new URL(`${prefix}/${encodeURIComponent(name)}`, server.url);

			const before = calls.length;

			const response = await fetch(url);

			expect(response.status).toBe(200);
			expect(await response.text()).toBe(contents);
			expect(calls.length - before).toBe(1);

			const head = await fetch(url, { method: 'HEAD' });

			expect(head.status).toBe(200);
			expect(await head.text()).toBe('');
			expect(head.headers.get('content-length')).toBe(String(Buffer.byteLength(contents)));
			expect(calls.length - before).toBe(2);
		}

		const denied = await fetch(
			new URL(`${prefix}/${encodeURIComponent(filenames[0] ?? '')}`, server.url),
			{ headers: { 'x-deny': '1' } },
		);

		expect(denied.status).toBe(403);
		expect(await denied.text()).toBe('denied');

		const traversal = relative(directory, privateFile).replaceAll('/', '%2f');

		const escaped = await fetch(new URL(`${prefix}/${traversal}`, server.url));

		expect(escaped.status).toBe(404);
		expect(await escaped.text()).not.toContain('private fixture outside the document root');

		for (const path of ['/', '/api/users', '/users', '/client-side-route']) {
			const response = await fetch(new URL(path, server.url));

			expect(response.status).toBe(404);
			expect(await response.text()).not.toContain('Private document');
		}
	} finally {
		await server.stop(true);

		await rm(owned, { recursive: true, force: true });
	}
});
