/** The command line boots an application with the copy of the framework the application runs. */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { version } from '../../../packages/strata-cli/package.json';
import { commandDefinition } from '../../../packages/strata-cli/src/commandDefinitions';
import { bootstrapOf, pageBuildOf } from '../../../packages/strata-cli/src/loadApplication';

const made: string[] = [];

afterAll(async () => {
	for (const directory of made) {
		await rm(directory, { recursive: true, force: true });
	}
});

/** A project with the framework package installed, its bootstrap where the package finds it. */
async function project(frameworkVersion: string): Promise<string> {
	const root = await empty();

	const framework = join(root, 'node_modules/@getstrata/framework');

	const bootstrap = join(framework, 'node_modules/@getstrata/bootstrap');

	const files: Record<string, string> = {
		[join(framework, 'package.json')]: JSON.stringify({
			name: '@getstrata/framework',
			version: frameworkVersion,
			exports: { './application': './dist/application.js' },
		}),
		[join(framework, 'dist/application.js')]: '',
		[join(bootstrap, 'package.json')]: JSON.stringify({
			name: '@getstrata/bootstrap',
			exports: { './application': './application.js', './react/build': './build.js' },
		}),
		[join(bootstrap, 'application.js')]: "export const from = 'the framework package';\n",
		[join(bootstrap, 'build.js')]: "export const from = 'the framework package';\n",
	};

	for (const [path, contents] of Object.entries(files)) {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, contents);
	}

	return root;
}

async function empty(): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'strata-load-')));

	made.push(root);

	return root;
}

describe('the framework an application runs', () => {
	test('is the one its framework package depends on', async () => {
		const bootstrap = await bootstrapOf(await project(version));

		expect(Reflect.get(bootstrap, 'from')).toBe('the framework package');
	});

	test('is found from a directory above, where a workspace installs it', async () => {
		const root = join(await project(version), 'apps/shop');

		await mkdir(root, { recursive: true });

		expect(Reflect.get(await bootstrapOf(root), 'from')).toBe('the framework package');
	});

	test('is checked by the page build too', async () => {
		const build = commandDefinition('build');

		if (build?.mode !== 'cli') {
			throw new Error('build is a command of the command line itself.');
		}

		const root = await project('0.0.1');

		await expect(Promise.resolve(build.handler({ root }, '')())).rejects.toThrow(
			'@getstrata/framework is 0.0.1',
		);
	});

	test('builds the pages its framework package serves', async () => {
		expect(Reflect.get(await pageBuildOf(await project(version)), 'from')).toBe(
			'the framework package',
		);
	});

	test('builds pages with its own copy where the project installed none', async () => {
		expect((await pageBuildOf(await empty())).writePageBuild).toBeFunction();
	});

	test.each([
		['0.0.1', version],
		['999.0.0', '999.0.0'],
	])('is refused at %s beside another command line', async (installed, both) => {
		await expect(bootstrapOf(await project(installed))).rejects.toThrow(
			`@getstrata/framework is ${installed} and @getstrata/cli is ${version}, which release together: run "bun add @getstrata/framework@${both} @getstrata/cli@${both}".`,
		);
	});
});
