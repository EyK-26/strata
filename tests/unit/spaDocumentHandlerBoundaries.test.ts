import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createSpaRoutes } from '@getstrata/bootstrap/createSpaRoutes';

import { createMockDependencies } from './testHelpers';

let distDirectory: string;

beforeAll(async () => {
	distDirectory = await mkdtemp(join(tmpdir(), 'strata-spa-boundaries-'));
	await writeFile(join(distDirectory, 'index.html'), '<!doctype html><p>shell</p>');
	await writeFile(join(distDirectory, 'users'), 'asset named like an API path');
});

afterAll(async () => {
	await rm(distDirectory, { recursive: true, force: true });
});

function spaHandler(prefix: string, path: string) {
	const routes = createSpaRoutes(createMockDependencies(new ServiceContainer(), {} as never), {
		prefix,
		distDirectory,
		viewsEnabled: true,
	});

	const route = routes[path];

	if (typeof route !== 'function') {
		throw new Error(`Expected SPA handler at ${path}`);
	}

	return route as (request: Request) => Promise<Response>;
}

describe('SPA document handler boundaries', () => {
	test('never serves SPA documents or assets for /api/ paths, even under an /api prefix', async () => {
		const handler = spaHandler('/api', '/api/*');

		const response = await handler(new Request('http://localhost/api/users'));

		expect(response.status).toBe(404);
		expect(await response.text()).toBe('Not found');
	});

	test('a request outside the mounted prefix receives the document shell, not an asset lookup', async () => {
		const handler = spaHandler('/app', '/app/*');

		const response = await handler(new Request('http://localhost/users'));

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
		expect(await response.text()).toBe('<!doctype html><p>shell</p>');
	});
});
