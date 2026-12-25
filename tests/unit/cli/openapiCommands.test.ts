import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	generateOpenApiSpec,
	renderOpenApiDocument,
	renderTypeScriptSdk,
} from '@getstrata/core/openapi/generator';

import { applicationCommands } from '../../../packages/strata-cli/src/applicationCommands';
import {
	createOpenApiCheckCommand,
	registerAppOpenApiRoutes,
} from '../../../packages/strata-cli/src/openapi';
import { compileRoutePlan } from '../../../src/bootstrap/routeCompiler';

import { writeFakeApplication } from './fakeApplication';
import { captureConsole, mockProcessExit, repoRoot } from './helpers';

const tempDirectories: string[] = [];

// Exercise the public command factories without booting a checked-in application.
const bootstrap = async () => ({
	routes: compileRoutePlan([
		{
			name: 'acceptance',
			routes: { '/api/acceptance': { GET: async () => Response.json({ ok: true }) } },
		},
	]).routes,
});

let cleanupRuns = 0;

const close = () => {
	cleanupRuns++;
};

const registerOpenApiRoutes = () => registerAppOpenApiRoutes(bootstrap);

const openapiCheckCommand = createOpenApiCheckCommand(bootstrap, close);

afterEach(async () => {
	cleanupRuns = 0;
	process.chdir(repoRoot);

	while (tempDirectories.length > 0) {
		const directory = tempDirectories.pop();

		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}
});

async function withOpenApiWorkspace(
	openapiContents: string,
	run: () => Promise<void>,
): Promise<void> {
	const tempDirectory = await mkdtemp(join(tmpdir(), 'strata-openapi-check-'));

	tempDirectories.push(tempDirectory);

	const docsDirectory = join(tempDirectory, 'docs');

	await mkdir(docsDirectory, { recursive: true });
	await writeFile(join(docsDirectory, 'openapi.json'), openapiContents, 'utf8');

	process.chdir(tempDirectory);
	await run();
}

test('application commands select SDK generation and check drift only with --sdk', async () => {
	const output = captureConsole();

	const exit = mockProcessExit();

	try {
		await withOpenApiWorkspace('', async () => {
			const root = process.cwd();

			const application = join(root, 'application.ts');

			await writeFile(
				application,
				`
export async function inspectRoutes(environment) {
  if (!Object.isFrozen(environment)) throw new Error("Missing command snapshot");
  return { inventory: [{ path: "/api/v1/catalog", method: "GET", middleware: [], openApi: { operationId: "catalog" } }] };
}
`,
			);

			const commands = applicationCommands({
				root,
				application: await writeFakeApplication(root, 'application.ts'),
			});

			const generate = await commands['openapi:generate']?.();

			const check = await commands['openapi:check']?.();

			if (!generate || !check) {
				throw new Error('Missing application OpenAPI commands.');
			}

			await generate();
			const sdk = Bun.file('sdk/typescript/client.ts');

			expect(await sdk.exists()).toBe(false);
			await check();
			await generate('--sdk');
			expect(await sdk.text()).toContain('catalog(');
			await check('--sdk');
			await Bun.write(sdk, 'outdated');
			await check();
			await expect(check('--sdk')).rejects.toThrow('process.exit');
		});
	} finally {
		exit.restore();
		output.restore();
	}

	expect(output.errors).toContain(
		'sdk/typescript/client.ts is missing or differs from the generated SDK.',
	);
});

describe('openapiCheckCommand', () => {
	test('checks SDK freshness only when requested', async () => {
		const spec = generateOpenApiSpec(await registerOpenApiRoutes());

		const output = captureConsole();

		const exit = mockProcessExit();

		const checkSdk = createOpenApiCheckCommand(bootstrap, close, undefined, true);

		try {
			await withOpenApiWorkspace(renderOpenApiDocument(spec), async () => {
				await openapiCheckCommand();
				await expect(checkSdk()).rejects.toThrow('process.exit');
				await Bun.write('sdk/typescript/client.ts', renderTypeScriptSdk(spec));
				await checkSdk();
				await Bun.write('sdk/typescript/client.ts', 'stale SDK');
				await expect(checkSdk()).rejects.toThrow('process.exit');
				await rm('sdk/typescript/client.ts');
				await mkdir('sdk/typescript/client.ts');
				await expect(checkSdk()).rejects.toMatchObject({ code: 'EISDIR' });
			});
		} finally {
			output.restore();
			exit.restore();
		}

		expect(output.errors).toContain(
			'sdk/typescript/client.ts is missing or differs from the generated SDK.',
		);
		expect(exit.getCode()).toBe(1);
	});

	test('passes when the committed contract matches with different JSON formatting', async () => {
		const inventory = await registerOpenApiRoutes();

		const generated = JSON.stringify(generateOpenApiSpec(inventory));

		const output = captureConsole();

		await withOpenApiWorkspace(generated, async () => {
			await openapiCheckCommand();
		});

		output.restore();

		expect(cleanupRuns).toBe(1);
		expect(output.errors).toHaveLength(0);
		expect(output.logs).toHaveLength(1);
		expect(output.logs[0]).toMatch(
			/^OpenAPI spec matches committed file \(\d+ operations, \d+ paths\)\.$/,
		);
	});

	test('explains how to create a missing contract', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'strata-openapi-missing-'));

		tempDirectories.push(directory);
		process.chdir(directory);
		const output = captureConsole();

		const exit = mockProcessExit();

		try {
			await expect(openapiCheckCommand()).rejects.toThrow('process.exit');
		} finally {
			output.restore();
			exit.restore();
		}

		expect(exit.getCode()).toBe(1);
		expect(output.errors).toEqual([
			'docs/openapi.json is missing.',
			'Run `bun strata openapi:generate` and commit docs/openapi.json.',
		]);
	});

	test('reports malformed JSON and releases the application before failing', async () => {
		const output = captureConsole();

		const exit = mockProcessExit();

		try {
			await withOpenApiWorkspace('{"openapi":', async () => {
				await expect(openapiCheckCommand()).rejects.toThrow('process.exit');
			});
		} finally {
			output.restore();
			exit.restore();
		}

		expect(cleanupRuns).toBe(1);
		expect(exit.getCode()).toBe(1);
		expect(output.errors).toEqual([
			'docs/openapi.json is not valid JSON.',
			'Run `bun strata openapi:generate` and commit docs/openapi.json.',
		]);
	});

	test('preserves filesystem failures after releasing the application', async () => {
		const output = captureConsole();

		try {
			await withOpenApiWorkspace('{}', async () => {
				await rm('docs/openapi.json');
				await mkdir('docs/openapi.json');
				await expect(openapiCheckCommand()).rejects.toMatchObject({ code: 'EISDIR' });
			});
		} finally {
			output.restore();
		}

		expect(cleanupRuns).toBe(1);
		expect(output.errors).toEqual([]);
		expect(output.logs).toEqual([]);
	});

	test('fails when committed OpenAPI file drifts from generated spec', async () => {
		const output = captureConsole();

		const exit = mockProcessExit();

		try {
			await withOpenApiWorkspace('{"openapi":"3.1.0"}', async () => {
				await expect(openapiCheckCommand()).rejects.toThrow('process.exit');
			});
		} finally {
			output.restore();
			exit.restore();
		}

		expect(cleanupRuns).toBe(1);
		expect(exit.getCode()).toBe(1);
		expect(output.errors.some((line) => line.includes('OpenAPI spec drift detected.'))).toBe(true);
		expect(output.errors).toContain(
			'Run `bun strata openapi:generate` and commit docs/openapi.json.',
		);
	});
});

describe('openapi CLI validation failures', () => {
	let invalidOpenapiCheckCommand: typeof openapiCheckCommand;

	beforeAll(async () => {
		mock.module('@getstrata/core/openapi/validate', () => ({
			validateOpenApiSpec: () => ['Missing bearerAuth security scheme.'],
		}));

		const commands = await import('../../../packages/strata-cli/src/openapi');

		invalidOpenapiCheckCommand = commands.createOpenApiCheckCommand(bootstrap, close);
	});

	afterAll(() => {
		mock.restore();
	});

	test('openapiCheckCommand fails when generated OpenAPI spec is invalid', async () => {
		const inventory = await registerOpenApiRoutes();

		const generated = renderOpenApiDocument(generateOpenApiSpec(inventory));

		const output = captureConsole();

		const exit = mockProcessExit();

		try {
			await withOpenApiWorkspace(generated, async () => {
				await expect(invalidOpenapiCheckCommand()).rejects.toThrow('process.exit');
			});
		} finally {
			output.restore();
			exit.restore();
		}

		expect(cleanupRuns).toBe(1);
		expect(exit.getCode()).toBe(1);
		expect(output.errors.some((line) => line.includes('OpenAPI validation failed:'))).toBe(true);
		expect(output.errors.some((line) => line.includes('Missing bearerAuth security scheme.'))).toBe(
			true,
		);
	});
});
