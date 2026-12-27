import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createOpenApiGenerateCommand, registerAppOpenApiRoutes } from '#cli/openapi';
import { generateOpenApiSpec } from '#core/openapi/generator';

import { ServiceContainer } from '../../../src/core/contracts/container';
import { compileMap, compileMaps } from '../../helpers/compileRoutes';
import { kernelRoutes } from '../../helpers/kernelRoutes';
import { createMockDependencies } from '../testHelpers';

import { captureConsole, repoRoot } from './helpers';

/** What the kernel reads to compose the handlers of these maps. */
const dependencies = () => createMockDependencies(new ServiceContainer());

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
				async () => ({ routes: compileMap({ '/items': () => Response.json([]) }) }),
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

	test('a failed formatter preserves the committed document and releases the application', () =>
		withTempWorkspace(async (workspace) => {
			await mkdir('docs');
			await writeFile('docs/openapi.json', '{"openapi":"fixture"}');

			let cleanupRuns = 0;

			const command = createOpenApiGenerateCommand(
				async () => ({ routes: compileMap({ '/items': () => Response.json([]) }) }),
				() => {
					cleanupRuns++;
				},
			);

			const spawn = Bun.spawn;

			const formatter = spyOn(Bun, 'spawn').mockImplementationOnce(() =>
				spawn([process.execPath, '--eval', 'console.error("formatter failed"); process.exit(7)'], {
					stdout: 'pipe',
					stderr: 'pipe',
				}),
			);

			const output = captureConsole();

			try {
				await expect(command()).rejects.toThrow(
					'Could not format docs/openapi.json. formatter failed',
				);
			} finally {
				formatter.mockRestore();
				output.restore();
			}

			expect(cleanupRuns).toBe(1);
			expect(output.logs).toEqual([]);
			expect(await readFile(join(workspace, 'docs/openapi.json'), 'utf8')).toBe(
				'{"openapi":"fixture"}',
			);
		}));

	test('still writes docs/openapi.json when docs/ already exists', async () => {
		await withTempWorkspace(async (workspace) => {
			await mkdir(join(workspace, 'docs'), { recursive: true });

			const command = createOpenApiGenerateCommand(async () => ({
				routes: compileMap({ '/items': () => Response.json([]) }),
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

	test('writes the SDK only when requested', async () => {
		await withTempWorkspace(async (workspace) => {
			const bootstrap = async () => ({
				routes: compileMap({ '/api/v1/items': { GET: () => Response.json([]) } }),
			});

			const sdkPath = join(workspace, 'sdk/typescript/client.ts');

			const output = captureConsole();

			try {
				await mkdir(join(workspace, 'sdk/typescript'), { recursive: true });
				await writeFile(sdkPath, 'owned content');
				await createOpenApiGenerateCommand(bootstrap)();
				expect(await readFile(sdkPath, 'utf8')).toBe('owned content');

				await createOpenApiGenerateCommand(
					bootstrap,
					undefined,
					{
						appName: 'Inventory',
					},
					true,
				)();
				expect(await readFile(sdkPath, 'utf8')).toContain('export function createClient');
				expect(output.logs).toContain('TypeScript SDK written to sdk/typescript/client.ts.');
			} finally {
				output.restore();
			}
		});
	});
});

describe('registerAppOpenApiRoutes', () => {
	test('excludes only HTML, catch-all and framework routes from immutable metadata', async () => {
		const inventory = await registerAppOpenApiRoutes(async () => ({
			routes: compileMaps(
				kernelRoutes(
					dependencies(),
					() => ({ '/api/v1/products': () => new Response('ok') }),
					'api',
				),
				kernelRoutes(dependencies(), () => ({ '/admin/notes': () => new Response('html') }), 'web'),
				{
					'/app': () => new Response(),
					'/_strata/pages/:file': () => new Response(),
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
			routes: compileMaps(
				kernelRoutes(
					dependencies(),
					() => ({ '/notes': { GET: () => new Response('html') } }),
					'web',
				),
				kernelRoutes(
					dependencies(),
					() => ({ '/notes': { POST: () => new Response('{}') } }),
					'api',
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
				routes: compileMap({
					'/api/v1/products': () => new Response(),
					'/portal': () => new Response(),
					'/portal/dashboard': () => new Response(),
					'/app/legacy': () => new Response(),
				}),
			})),
			registerAppOpenApiRoutes(async () => ({
				routes: compileMap({ '/other': { POST: () => new Response() } }),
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
				async () => ({ routes: compileMap({ '/items': () => Response.json([]) }) }),
				close,
			)(),
		).rejects.toThrow();
		expect(closes).toBe(2);
	});
	await withTempWorkspace(async () => {
		const failure = new Error('cleanup failed');

		await expect(
			createOpenApiGenerateCommand(
				async () => ({ routes: compileMap({ '/items': () => Response.json([]) }) }),
				() => {
					throw failure;
				},
			)(),
		).rejects.toBe(failure);
	});
});
