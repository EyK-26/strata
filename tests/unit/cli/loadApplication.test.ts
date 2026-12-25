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
async function project(frameworkVersion: string, depends = true): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'strata-load-')));

	made.push(root);

	const framework = join(root, 'node_modules/@getstrata/framework');

	const bootstrap = join(framework, 'node_modules/@getstrata/bootstrap');

	const files: Record<string, string> = {
		[join(root, 'package.json')]: JSON.stringify({
			dependencies: depends ? { '@getstrata/framework': frameworkVersion } : {},
		}),
		[join(root, 'node_modules/@getstrata/bootstrap/package.json')]: JSON.stringify({
			name: '@getstrata/bootstrap',
			exports: { './application': './application.js' },
		}),
		[join(root, 'node_modules/@getstrata/bootstrap/application.js')]:
			"export const from = 'the application';\n",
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

describe('the framework an application runs', () => {
	test('is the one its framework package depends on', async () => {
		const bootstrap = await bootstrapOf(await project(version));

		expect(Reflect.get(bootstrap, 'from')).toBe('the framework package');
	});

	test('is its own where it does not depend on the installed framework package', async () => {
		const bootstrap = await bootstrapOf(await project('0.0.1', false));

		expect(Reflect.get(bootstrap, 'from')).toBe('the application');
	});

	test.each([
		[['apps/*'], true],
		[['./apps/*'], true],
		[['./apps/shop/'], true],
		[['packages/*'], false],
		[['!apps/old', 'packages/*'], false],
		[['apps/*', '!./apps/shop'], false],
	])(
		'is found where a workspace root of %p declares the framework package: %p',
		async (workspaces, member) => {
			const top = await project('0.0.1', false);

			await writeFile(
				join(top, 'package.json'),
				JSON.stringify({ workspaces, devDependencies: { '@getstrata/framework': '0.0.1' } }),
			);

			const root = join(top, 'apps/shop');

			await mkdir(root, { recursive: true });
			await writeFile(join(root, 'package.json'), '{}');

			const loaded = bootstrapOf(root).then(
				() => 'its own',
				(error: Error) => error.message,
			);

			expect(await loaded).toStartWith(member ? '@getstrata/framework is 0.0.1' : 'its own');
		},
	);

	test('names the manifest it cannot read', async () => {
		const root = await project('0.0.1');

		await writeFile(join(root, 'package.json'), '{');
		await expect(bootstrapOf(root)).rejects.toThrow(
			`${join(root, 'package.json')} is not valid JSON.`,
		);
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

	test('is its own where it has no manifest', async () => {
		const root = await project('0.0.1');

		await rm(join(root, 'package.json'));

		expect(Reflect.get(await bootstrapOf(root), 'from')).toBe('the application');
	});

	test('builds the pages its framework package serves', async () => {
		expect(Reflect.get(await pageBuildOf(await project(version)), 'from')).toBe(
			'the framework package',
		);
	});

	test('builds pages with its own copy where the project installed none', async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'strata-load-')));

		made.push(root);

		expect((await pageBuildOf(root)).writePageBuild).toBeFunction();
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
