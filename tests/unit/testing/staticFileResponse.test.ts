import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createWebServer } from '../../../src/bootstrap/web/server';
import { findPublicAsset, staticFileResponse } from '../../../src/bootstrap/web/staticFileResponse';

const contents = 'Metadata validators: Žluťoučký kůň.\n';

const time = new Date('2026-02-03T04:05:06.789Z');

async function fixture(work: (path: string) => Promise<void>): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), 'strata-static-validators-'));

	const path = join(directory, 'fixture.txt');

	try {
		await writeFile(path, contents);
		await utimes(path, time, time);
		await work(path);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

function request(method = 'GET', headers?: Record<string, string>): Request {
	return new Request('http://static.test/assets/fixture.txt', { method, headers });
}

test('Bun file metadata produces stable GET/HEAD validators and a byte-accurate length', () =>
	fixture(async (path) => {
		const response = staticFileResponse(request(), Bun.file(path));

		const head = staticFileResponse(request('HEAD'), Bun.file(path));

		expect(response.status).toBe(200);
		expect(response.headers.get('etag')).toStartWith('W/"');
		expect(head.headers.get('etag')).toBe(response.headers.get('etag'));
		expect(response.headers.get('last-modified')).toBe('Tue, 03 Feb 2026 04:05:06 GMT');
		expect(head.headers.get('last-modified')).toBe(response.headers.get('last-modified'));
		expect(head.headers.get('content-length')).toBe(String(Buffer.byteLength(contents)));
		expect(head.headers.get('content-type')).toContain('text/plain');
		expect(await response.text()).toBe(contents);
		expect(await head.text()).toBe('');
	}));

test('If-None-Match uses weak comparison, lists and wildcard on both safe methods', () =>
	fixture(async (path) => {
		const first = staticFileResponse(request('HEAD'), Bun.file(path));

		const etag = first.headers.get('etag');

		expect(typeof etag).toBe('string');

		if (!etag) {
			throw new Error('Missing fixture validator.');
		}

		const strong = etag.slice(2);

		for (const method of ['GET', 'HEAD']) {
			for (const condition of [etag, strong, '*', ` "other", ${strong} `]) {
				const response = staticFileResponse(
					request(method, {
						'if-none-match': condition,
					}),
					Bun.file(path),
				);

				expect(response.status).toBe(304);
				expect(response.headers.get('etag')).toBe(etag);
				expect(response.headers.get('last-modified')).toBe(first.headers.get('last-modified'));
				expect(response.headers.has('content-length')).toBe(false);
				expect(await response.text()).toBe('');
			}
		}
	}));

test('nonmatching and empty entity tags override a matching modification date', () =>
	fixture(async (path) => {
		const first = staticFileResponse(request('HEAD'), Bun.file(path));

		const etag = first.headers.get('etag');

		if (!etag) {
			throw new Error('Missing fixture validator.');
		}

		for (const condition of ['', '"different"', `w/${etag.slice(2)}`]) {
			const response = staticFileResponse(
				request('GET', {
					'if-none-match': condition,
					'if-modified-since': 'Tue, 03 Feb 2026 04:05:06 GMT',
				}),
				Bun.file(path),
			);

			expect(response.status).toBe(200);
			expect(response.headers.get('etag')).toBe(etag);
			expect(await response.text()).toBe(contents);
		}
	}));

test('modification dates compare at HTTP second precision and invalid or older dates are ignored', () =>
	fixture(async (path) => {
		for (const method of ['GET', 'HEAD']) {
			for (const since of ['Tue, 03 Feb 2026 04:05:06 GMT', 'Wed, 04 Feb 2026 04:05:06 GMT']) {
				const response = staticFileResponse(
					request(method, {
						'if-modified-since': since,
					}),
					Bun.file(path),
				);

				expect(response.status).toBe(304);
				expect(await response.text()).toBe('');
			}

			for (const since of ['', 'not a date', 'Tue, 03 Feb 2026 04:05:05 GMT']) {
				const response = staticFileResponse(
					request(method, {
						'if-modified-since': since,
					}),
					Bun.file(path),
				);

				expect(response.status).toBe(200);
				expect(await response.text()).toBe(method === 'HEAD' ? '' : contents);
			}
		}
	}));

test('metadata validators change after a same-size modification without hashing contents', () =>
	fixture(async (path) => {
		const first = staticFileResponse(request('HEAD'), Bun.file(path));

		const nextTime = new Date(time.getTime() + 2000);

		await writeFile(path, contents.replace('Metadata', 'Changed!'));
		await utimes(path, nextTime, nextTime);
		const changed = staticFileResponse(
			request('HEAD', {
				'if-none-match': first.headers.get('etag') ?? '',
			}),
			Bun.file(path),
		);

		expect(changed.status).toBe(200);
		expect(changed.headers.get('etag')).not.toBe(first.headers.get('etag'));
		expect(changed.headers.get('content-length')).toBe(first.headers.get('content-length'));
		expect(changed.headers.get('last-modified')).not.toBe(first.headers.get('last-modified'));
	}));

test('other methods retain their existing file response without conditional revalidation', () =>
	fixture(async (path) => {
		const response = staticFileResponse(request('POST', { 'if-none-match': '*' }), Bun.file(path));

		expect(response.status).toBe(200);
		expect(response.headers.has('etag')).toBe(false);
		expect(await response.text()).toBe(contents);
	}));

test('asset aliases only serve visible files inside the public root', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'strata-static-aliases-'));

	const root = join(directory, 'public');

	try {
		await mkdir(join(root, 'assets', '.drafts'), { recursive: true });
		await writeFile(join(root, 'assets', '.drafts', 'notes.txt'), 'unpublished fixture');
		await writeFile(join(root, 'assets', 'public.txt'), 'published fixture');
		await writeFile(join(directory, 'outside.txt'), 'external fixture');
		await symlink('.drafts/notes.txt', join(root, 'assets', 'hidden-alias.txt'));
		await symlink('public.txt', join(root, 'assets', 'public-alias.txt'));
		await symlink(join(directory, 'outside.txt'), join(root, 'assets', 'outside-alias.txt'));

		const asset = await findPublicAsset(root, '/assets/public-alias.txt');

		expect(await asset?.text()).toBe('published fixture');
		expect(await findPublicAsset(root, '/assets/.drafts/notes.txt')).toBeUndefined();
		expect(await findPublicAsset(root, '/assets/hidden-alias.txt')).toBeUndefined();
		expect(await findPublicAsset(root, '/assets/outside-alias.txt')).toBeUndefined();
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('native public files revalidate and internal or external hidden files stay private', async () => {
	const fixture = await mkdtemp(join(tmpdir(), 'strata-public-'));

	const root = join(fixture, 'public');

	await mkdir(join(root, 'assets'), { recursive: true });
	await writeFile(join(root, 'robots.txt'), 'User-agent: *');
	await writeFile(join(root, 'assets/.local'), 'local fixture');
	await writeFile(join(fixture, 'private.txt'), 'outside fixture');
	await symlink(join(fixture, 'private.txt'), join(root, 'assets/link.txt'));
	const server = createWebServer({ port: 0, publicDir: root, native: { hostname: '127.0.0.1' } });

	try {
		const robots = await fetch(new URL('/robots.txt', server.url));

		expect(await robots.text()).toBe('User-agent: *');
		expect(robots.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
		const etag = robots.headers.get('ETag');

		if (!etag) {
			throw new Error('Public asset has no validator');
		}

		const conditional = await fetch(new URL('/robots.txt', server.url), {
			headers: { 'If-None-Match': etag },
		});

		expect(conditional.status).toBe(304);
		expect(conditional.headers.get('Cache-Control')).toBe(robots.headers.get('Cache-Control'));

		for (const path of ['/assets/%2elocal', '/assets/link.txt']) {
			const response = await fetch(new URL(path, server.url));

			expect(response.status).toBe(404);
			await response.body?.cancel();
		}
	} finally {
		await server.stop(true);
		await rm(fixture, { recursive: true, force: true });
	}
});
