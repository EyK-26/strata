import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const repository = resolve(import.meta.dir, '../..');

type Manifest = {
	dependencies: Record<string, string>;
	imports?: Record<string, string>;
};

/**
 * Has an application run the framework of a checkout: `@getstrata/framework` in its
 * `node_modules` is links to the sources, with the internal paths that probes import. Nothing is
 * copied, so a test that uses it runs the checkout and not the published package, and it does not
 * type-check the application: the published declarations are what an application compiles against.
 */
async function linkCheckoutFramework(
	manifest: Manifest,
	app: string,
	checkout: string,
): Promise<void> {
	const framework = join(checkout, 'packages/strata-framework');

	delete manifest.dependencies['@getstrata/framework'];
	manifest.imports = {
		...manifest.imports,
		'#core/*': '@getstrata/framework/core/*',
		'#bootstrap/*': '@getstrata/framework/bootstrap/*',
	};

	const target = join(app, 'node_modules/@getstrata/framework');

	await mkdir(target, { recursive: true });
	await mkdir(join(app, 'node_modules/.bin'), { recursive: true });

	for (const [name, source] of [
		['public', join(framework, 'src')],
		['core', join(checkout, 'src/core')],
		['bootstrap', join(checkout, 'src/bootstrap')],
	] as const) {
		await rm(join(target, name), { force: true });
		await symlink(source, join(target, name));
	}

	await writeFile(
		join(target, 'package.json'),
		JSON.stringify({
			name: '@getstrata/framework',
			type: 'module',
			exports: {
				'./*': './public/*.ts',
				'./core/*': './core/*.ts',
				'./bootstrap/*': './bootstrap/*.ts',
			},
		}),
	);

	const bin = join(app, 'node_modules/.bin/strata');

	await rm(bin, { force: true });
	await symlink(join(framework, 'cli/cli.ts'), bin);
}

/** A page renders with one copy of React: what was installed in `modules` takes the checkout's. */
async function shareCheckoutReact(modules: string, checkout = repository): Promise<void> {
	for (const name of ['react', 'react-dom']) {
		const installed = join(modules, name);

		if (await Bun.file(join(installed, 'package.json')).exists()) {
			await rm(installed, { recursive: true, force: true });
			await symlink(join(checkout, 'node_modules', name), installed);
		}
	}
}

async function bunInstall(app: string): Promise<void> {
	const result = Bun.spawnSync({
		cmd: [process.execPath, 'install', '--prefer-offline'],
		cwd: app,
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
		killSignal: 'SIGKILL',
	});

	if (result.exitCode !== 0) {
		throw new Error(
			`Generated-app installation failed (${result.exitCode ?? result.signalCode ?? 'timeout'}) in ${app}:\n${new TextDecoder().decode(result.stdout)}\n${new TextDecoder().decode(result.stderr)}`,
		);
	}
}

/**
 * Installs a generated application so that it runs the framework of a checkout, by default this
 * one. `install` replaces the plain `bun install`, for a caller that owns its child processes.
 */
async function installOnCheckout(
	app: string,
	{ checkout = repository, install = bunInstall } = {},
): Promise<void> {
	const manifestPath = join(app, 'package.json');

	const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

	await linkCheckoutFramework(manifest, app, checkout);
	await writeFile(manifestPath, JSON.stringify(manifest));
	await install(app);
	await shareCheckoutReact(join(app, 'node_modules'), checkout);
}

export { installOnCheckout, repository, shareCheckoutReact };
