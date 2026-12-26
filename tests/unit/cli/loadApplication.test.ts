/** The command line an application runs is the one of the framework it installed. */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { applicationCli } from '#cli/applicationCli';

const made: string[] = [];

afterAll(async () => {
	for (const directory of made) {
		await rm(directory, { recursive: true, force: true });
	}
});

async function empty(): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'strata-load-')));

	made.push(root);

	return root;
}

/** A project with a framework package of its own installed. */
async function project(): Promise<string> {
	const root = await empty();

	const framework = join(root, 'node_modules/@getstrata/framework');

	const files: Record<string, string> = {
		[join(framework, 'package.json')]: JSON.stringify({
			name: '@getstrata/framework',
			exports: { './application': './dist/application.js' },
		}),
		[join(framework, 'dist/application.js')]: '',
	};

	for (const [path, contents] of Object.entries(files)) {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, contents);
	}

	return root;
}

describe('the command line an application runs', () => {
	test('is the one of its own framework package when that is another copy', async () => {
		const root = await project();

		expect(applicationCli(root)).toBe(
			join(root, 'node_modules/@getstrata/framework/dist/cli/cli.js'),
		);
	});

	test('is found from a directory above, where a workspace installs it', async () => {
		const top = await project();

		const root = join(top, 'apps/shop');

		await mkdir(root, { recursive: true });
		expect(applicationCli(root)).toBe(
			join(top, 'node_modules/@getstrata/framework/dist/cli/cli.js'),
		);
	});

	test('is this one where the project installed none', async () => {
		expect(applicationCli(await empty())).toBeUndefined();
	});

	test('is this one where the application resolves this copy', async () => {
		expect(applicationCli(join(import.meta.dir, '../../..'))).toBeUndefined();
	});
});
