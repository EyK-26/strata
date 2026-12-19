import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { compileRouteMap, composeRouteMaps } from '@getstrata/bootstrap/routePlan';
import { generateOpenApiSpec } from '@getstrata/core/openapi/generator';

import {
	createOpenApiGenerateCommand,
	registerAppOpenApiRoutes,
} from '../../../packages/strata-cli/src/openapi';

import { captureConsole, repoRoot } from './helpers';

const tempDirectories: string[] = [];

afterEach(async () => {
	process.chdir(repoRoot);

	while (tempDirectories.length > 0) {
		const directory = tempDirectories.pop();

		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}
});

async function withTempWorkspace(run: (workspace: string) => Promise<void>): Promise<void> {
	const created = await mkdtemp(join(tmpdir(), 'strata-openapi-generate-'));

	tempDirectories.push(created);
	const workspace = await realpath(created);

	process.chdir(workspace);
	await run(workspace);
}

describe('createOpenApiGenerateCommand', () => {
	test('creates docs/ when the output directory is missing', async () => {
		await withTempWorkspace(async (workspace) => {
			expect(existsSync(join(workspace, 'docs'))).toBe(false);

			let cleanupRuns = 0;

			const command = createOpenApiGenerateCommand(
				async () => ({ routes: { '/items': () => Response.json([]) } }),
				() => {
					cleanupRuns++;
				},
			);

			const output = captureConsole();

			try {
				await command();
			} finally {
				output.restore();
			}

			const jsonPath = join(workspace, 'docs/openapi.json');

			const contents = await readFile(jsonPath, 'utf8');

			expect(contents).toContain('"openapi"');
			expect(cleanupRuns).toBe(1);
			expect(output.logs[0]).toMatch(
				/^OpenAPI spec written to .*docs\/openapi\.json \(\d+ operations, \d+ paths\)\.$/,
			);
		});
	});

	test('still writes docs/openapi.json when docs/ already exists', async () => {
		await withTempWorkspace(async (workspace) => {
			await mkdir(join(workspace, 'docs'), { recursive: true });

			const command = createOpenApiGenerateCommand(async () => ({
				routes: { '/items': () => Response.json([]) },
			}));

			const output = captureConsole();

			try {
				await command();
			} finally {
				output.restore();
			}

			expect(existsSync(join(workspace, 'docs/openapi.json'))).toBe(true);
		});
	});
});

describe('registerAppOpenApiRoutes', () => {
	test('excludes only HTML and catch-all routes from immutable metadata', async () => {
		const inventory = await registerAppOpenApiRoutes(async () => ({
			routes: composeRouteMaps(
				compileRouteMap(
					{ '/api/v1/products': () => new Response('ok') },
					{ middleware: ['global', 'api'] },
				),
				compileRouteMap(
					{ '/admin/notes': () => new Response('html') },
					{ middleware: ['global', 'web'] },
				),
				{
					'/app': () => new Response(),
					'/*': () => new Response(),
					'/api/*': () => new Response(),
					'/health': () => new Response(),
				},
			),
		}));

		expect(Object.keys(generateOpenApiSpec(inventory).paths).sort()).toEqual([
			'/api/v1/products',
			'/app',
			'/health',
		]);
		expect(Object.isFrozen(inventory)).toBe(true);
		expect(Object.isFrozen(inventory[0]?.middleware)).toBe(true);
	});

	test('keeps API methods on a shared path and omits the web methods', async () => {
		const inventory = await registerAppOpenApiRoutes(async () => ({
			routes: composeRouteMaps(
				compileRouteMap(
					{ '/notes': { GET: () => new Response('html') } },
					{ middleware: ['global', 'web'] },
				),
				compileRouteMap(
					{ '/notes': { POST: () => new Response('{}') } },
					{ middleware: ['global', 'api'] },
				),
			),
		}));

		const spec = generateOpenApiSpec(inventory);

		expect(Object.keys(spec.paths)).toEqual(['/notes']);
		expect(Object.keys(spec.paths['/notes'] ?? {})).toEqual(['post']);
	});

	test('keeps application paths isolated across concurrent CLI bootstraps', async () => {
		const [first, second] = await Promise.all([
			registerAppOpenApiRoutes(async () => ({
				routes: {
					'/api/v1/products': () => new Response(),
					'/portal': () => new Response(),
					'/portal/dashboard': () => new Response(),
					'/app/legacy': () => new Response(),
				},
			})),
			registerAppOpenApiRoutes(async () => ({
				routes: { '/other': { POST: () => new Response() } },
			})),
		]);

		expect(Object.keys(generateOpenApiSpec(first).paths).sort()).toEqual([
			'/api/v1/products',
			'/app/legacy',
			'/portal',
			'/portal/dashboard',
		]);
		expect(Object.keys(generateOpenApiSpec(second).paths)).toEqual(['/other']);
		expect(Object.keys(generateOpenApiSpec(first).paths).sort()).toEqual([
			'/api/v1/products',
			'/app/legacy',
			'/portal',
			'/portal/dashboard',
		]);
	});
});

test('OpenAPI closes after bootstrap or output failure and propagates cleanup failure', async () => {
	let closes = 0;

	const close = () => {
		closes++;
	};

	const bootFailure = new Error('bootstrap failed');

	await expect(
		createOpenApiGenerateCommand(async () => {
			throw bootFailure;
		}, close)(),
	).rejects.toBe(bootFailure);
	expect(closes).toBe(1);
	await withTempWorkspace(async (workspace) => {
		await Bun.write(join(workspace, 'docs'), 'not a directory');
		await expect(
			createOpenApiGenerateCommand(
				async () => ({ routes: { '/items': () => Response.json([]) } }),
				close,
			)(),
		).rejects.toThrow();
		expect(closes).toBe(2);
	});
	await withTempWorkspace(async () => {
		const failure = new Error('cleanup failed');

		await expect(
			createOpenApiGenerateCommand(
				async () => ({ routes: { '/items': () => Response.json([]) } }),
				() => {
					throw failure;
				},
			)(),
		).rejects.toBe(failure);
	});
});
