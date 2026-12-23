import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createWebServer } from '@getstrata/bootstrap/web/server';

import { maintenanceResource } from '../../src/bootstrap/application/maintenance';

test('maintenance admission precedes handler dispatch, keeps liveness and follows operator changes', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-gate-'));

	const directory = join(root, '.strata');

	const file = join(directory, 'maintenance.json');

	let refresh = () => {};

	let closed = false;

	const resource = maintenanceResource(root, (callback) => {
		refresh = callback;

		return () => {
			closed = true;
		};
	});

	const gate = await resource.open(new AbortController().signal);

	if (!gate.ok) {
		throw gate.error;
	}

	let hits = 0;

	const server = createWebServer({
		port: 0,
		native: { hostname: '127.0.0.1' },
		maintenance: gate.value,
		routes: {
			'/live': () => new Response('live'),
			'/api/test': () => {
				hits++;

				return new Response('normal');
			},
		},
	});

	const get = (path = '/api/test') => fetch(new URL(path, server.url));

	try {
		expect(await (await get()).text()).toBe('normal');
		await mkdir(directory);
		refresh();
		expect(gate.value.retryAfter).toBeUndefined();
		for (const content of [
			'bad',
			'{}',
			'null',
			'x'.repeat(257),
			'{"retryAfter":-1}',
			'{"retryAfter":99999}',
		]) {
			await writeFile(file, content);
			refresh();
			expect(gate.value.retryAfter).toBe(60);
		}

		await writeFile(file, '{"retryAfter":17}');
		refresh();
		const response = await get();

		expect(response.status).toBe(503);
		expect(response.headers.get('retry-after')).toBe('17');
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await response.json()).toMatchObject({ error: 'Service Unavailable' });
		expect(await (await get('/live')).text()).toBe('live');
		expect(hits).toBe(1);
		await unlink(file);
		refresh();
		expect(await (await get()).text()).toBe('normal');
		await rm(directory, { recursive: true });
		await symlink(root, directory);
		refresh();
		expect(gate.value.retryAfter).toBe(60);
	} finally {
		server.stop(true);
		await resource.close(gate.value, { reason: 'stop', signal: new AbortController().signal });
		await rm(root, { recursive: true, force: true });
	}
	expect(closed).toBe(true);
});

test('maintenance polling is disposable on server shutdown', async () => {
	const resource = maintenanceResource(import.meta.dir);

	const signal = new AbortController().signal;

	const gate = await resource.open(signal);

	if (!gate.ok) {
		throw gate.error;
	}

	expect(gate.value.retryAfter).toBeUndefined();
	await resource.close(gate.value, { signal, reason: 'stop' });
});
