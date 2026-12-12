import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

async function withTempProject(run: (workspace: string) => Promise<void>): Promise<void> {
	const created = await mkdtemp(join(tmpdir(), 'strata-cli-generate-'));

	tempDirectories.push(created);
	const workspace = await realpath(created);

	await mkdir(join(workspace, 'docs'), { recursive: true });
	process.chdir(workspace);

	await run(workspace);
}

async function addPageRenderer(workspace: string): Promise<void> {
	await mkdir(join(workspace, 'resources/js'), { recursive: true });
	await writeFile(
		join(workspace, 'resources/js/render.tsx'),
		'export function renderPage() { return "<html></html>"; }\n',
	);
}

describe('newCommand', () => {
	test('writes FRONTEND_MODE to the selected env file', async () => {
		await withTempProject(async (workspace) => {
			const { newCommand } = await import('../../../src/cli/commands/new');

			const output = captureConsole();

			try {
				await addPageRenderer(workspace);
				await newCommand('--frontend=react', '--env=.env.test');
			} finally {
				output.restore();
			}

			const envContents = await readFile(join(workspace, '.env.test'), 'utf8');

			expect(envContents).toContain('FRONTEND_MODE=react');
			expect(output.logs.some((line) => line.includes('Frontend mode set to "react"'))).toBe(true);
			expect(output.logs.some((line) => line.includes('Server React pages enabled:'))).toBe(true);
		});
	});

	test('defaults to api-only mode', async () => {
		await withTempProject(async (workspace) => {
			const { newCommand } = await import('../../../src/cli/commands/new');

			const output = captureConsole();

			try {
				await newCommand('--env=.env.test');
			} finally {
				output.restore();
			}

			const envContents = await readFile(join(workspace, '.env.test'), 'utf8');

			expect(envContents).toContain('FRONTEND_MODE=api');
			expect(output.logs.some((line) => line.includes('API-only mode enabled.'))).toBe(true);
		});
	});

	test('updates an existing env value in place', async () => {
		await withTempProject(async (workspace) => {
			await writeFile(join(workspace, '.env.test'), 'FRONTEND_MODE=api\nOTHER=value\n', 'utf8');
			const { newCommand } = await import('../../../src/cli/commands/new');

			await addPageRenderer(workspace);
			await newCommand('--frontend=react', '--env=.env.test');

			const envContents = await readFile(join(workspace, '.env.test'), 'utf8');

			expect(envContents).toContain('FRONTEND_MODE=react');
			expect(envContents).toContain('OTHER=value');
		});
	});

	test('refuses in-place React setup before touching an app without its page renderer', async () => {
		await withTempProject(async (workspace) => {
			const { newCommand } = await import('../../../src/cli/commands/new');

			await expect(newCommand('--frontend=react', '--env=.env.test')).rejects.toThrow(
				'bunx create-strata',
			);
			expect(existsSync(join(workspace, '.env.test'))).toBe(false);
			expect(existsSync(join(workspace, 'resources'))).toBe(false);
			expect(existsSync(join(workspace, 'frontend'))).toBe(false);
		});
	});

	test('parseFrontendMode accepts supported values', async () => {
		const { parseFrontendMode } = await import('../../../src/cli/commands/new');

		expect(parseFrontendMode('react')).toBe('react');
		expect(parseFrontendMode('api')).toBe('api');
		expect(parseFrontendMode(undefined)).toBe('api');
		expect(() => parseFrontendMode('unknown')).toThrow(
			'FRONTEND_MODE="unknown": expected one of api, react',
		);
	});

	test('parseTemplateMode mirrors frontend modes', async () => {
		const { parseTemplateMode } = await import('../../../src/cli/commands/new');

		expect(parseTemplateMode('react')).toBe('react');
		expect(parseTemplateMode('api')).toBe('api');
	});

	test('accepts --template alias', async () => {
		await withTempProject(async (workspace) => {
			const { newCommand } = await import('../../../src/cli/commands/new');

			await addPageRenderer(workspace);
			await newCommand('--template=react', '--env=.env.test');

			const envContents = await readFile(join(workspace, '.env.test'), 'utf8');

			expect(envContents).toContain('FRONTEND_MODE=react');
			expect(await Bun.file(join(workspace, 'resources/js/render.tsx')).exists()).toBe(true);
		});
	});

	test('copies api scaffold readme', async () => {
		await withTempProject(async (workspace) => {
			const { newCommand } = await import('../../../src/cli/commands/new');

			await newCommand('--template=api', '--env=.env.test');

			expect(await Bun.file(join(workspace, 'docs/API.md')).exists()).toBe(true);
		});
	});

	test('rejects removed frontend modes and options', async () => {
		await withTempProject(async (workspace) => {
			const { newCommand } = await import('../../../src/cli/commands/new');

			for (const mode of ['server-htmx', 'spa-react', 'hybrid']) {
				await expect(newCommand(`--frontend=${mode}`, '--env=.env.test')).rejects.toThrow(
					'expected one of api, react',
				);
			}

			await expect(newCommand('--env')).rejects.toThrow('Missing value for --env.');
			await expect(newCommand('--spa-prefix=/app')).rejects.toThrow('Unsupported new option');
			expect(existsSync(join(workspace, '.env.test'))).toBe(false);
		});
	});

	test('project name delegates to create-strata', async () => {
		await withTempProject(async (workspace) => {
			const { newCommand } = await import('../../../src/cli/commands/new');

			const output = captureConsole();

			try {
				await newCommand('kit-app', '--yes');
			} finally {
				output.restore();
			}

			expect(existsSync(join(workspace, 'kit-app/strata.layers.json'))).toBe(true);
			expect(output.logs.some((line) => line.includes('bun run db:migrate'))).toBe(true);
		});
	});

	test('project name is not consumed by --docker-services', async () => {
		await withTempProject(async (workspace) => {
			const { newCommand } = await import('../../../src/cli/commands/new');

			const output = captureConsole();

			try {
				await newCommand(
					'kit-pg',
					'--cache=redis',
					'--queue=redis',
					'--docker-services',
					'postgres',
					'--yes',
				);
			} finally {
				output.restore();
			}

			expect(existsSync(join(workspace, 'kit-pg/docker-compose.yml'))).toBe(true);
			const compose = await readFile(join(workspace, 'kit-pg/docker-compose.yml'), 'utf8');

			expect(compose).toContain('postgres:');
			expect(compose).not.toContain('redis:');
		});
	});
});

describe('openapiGenerateCommand', () => {
	test('writes the generated OpenAPI document to docs/openapi.json', async () => {
		await withTempProject(async (workspace) => {
			const { openapiGenerateCommand } = await import('../../../src/cli/commands/openapiGenerate');

			const output = captureConsole();

			try {
				await openapiGenerateCommand();
			} finally {
				output.restore();
			}

			const jsonPath = join(workspace, 'docs/openapi.json');

			const contents = await readFile(jsonPath, 'utf8');

			expect(contents).toContain('"openapi"');
			expect(output.logs[0]).toMatch(
				/^OpenAPI spec written to .*docs\/openapi\.json \(\d+ routes\)\.$/,
			);
		});
	});
});

describe('sdkGenerateCommand', () => {
	test('writes the generated TypeScript SDK client', async () => {
		await withTempProject(async (workspace) => {
			const { sdkGenerateCommand } = await import('../../../src/cli/commands/sdkGenerate');

			const output = captureConsole();

			try {
				await sdkGenerateCommand();
			} finally {
				output.restore();
			}

			const clientPath = join(workspace, 'sdk/typescript/client.ts');

			const contents = await readFile(clientPath, 'utf8');

			expect(contents).toContain('export');
			expect(output.logs[0]).toBe(`TypeScript SDK written to ${clientPath}.`);
		});
	});
});
