import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

/**
 * Installs the third-party packages of a generated application beside it, where its own imports
 * resolve them; `@getstrata/*` stays mapped to this repository's sources.
 */
async function installApplicationPackages(directory: string): Promise<void> {
	const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));

	const dependencies = Object.entries({
		...manifest.dependencies,
		...manifest.devDependencies,
	}).filter(([name]) => !name.startsWith('@getstrata/'));

	const parent = dirname(directory);

	await writeFile(
		join(parent, 'package.json'),
		JSON.stringify({ private: true, dependencies: Object.fromEntries(dependencies) }),
	);

	const install = Bun.spawn([process.execPath, 'install', '--prefer-offline'], {
		cwd: parent,
		stdout: 'ignore',
		stderr: 'pipe',
	});

	const [code, stderr] = await Promise.all([install.exited, new Response(install.stderr).text()]);

	if (code !== 0) {
		throw new Error(`The packages of the generated application do not install: ${stderr}`);
	}

	const modules = join(parent, 'node_modules');

	await mkdir(modules, { recursive: true });

	// The framework sources bring the repository's React; a page renders with one copy only.
	for (const name of ['react', 'react-dom'].filter((name) => manifest.dependencies[name])) {
		await rm(join(modules, name), { recursive: true, force: true });
		await symlink(resolve(import.meta.dir, '../../node_modules', name), join(modules, name));
	}
}

export { installApplicationPackages };
