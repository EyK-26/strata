import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { shareCheckoutReact } from './checkoutFramework';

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

	// The framework sources bring the repository's React.
	await shareCheckoutReact(modules);
}

export { installApplicationPackages };
