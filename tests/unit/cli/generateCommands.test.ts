import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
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
				/^OpenAPI spec written to .*docs\/openapi\.json \(\d+ operations, \d+ paths\)\.$/,
			);
		});
	});
});
