import { lstat, mkdir, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { version } from '../../../packages/strata-cli/package.json';

/** Turns a linked directory into one of its own that links each entry, so writes stay here. */
async function ownDirectory(path: string): Promise<void> {
	if (!(await lstat(path).catch(() => undefined))?.isSymbolicLink()) {
		return;
	}

	const target = await realpath(path);

	await rm(path);
	await mkdir(path);

	for (const entry of await readdir(target)) {
		await symlink(join(target, entry), join(path, entry));
	}
}

/**
 * A stand-in application for the CLI. `module`, relative to the root, exports by name what a
 * command runs, and a server.ts at the root is what `start` and `dev` run. The framework
 * installed beside them hands those back as a composed definition. `choices` are properties of
 * the definition src/app.ts exports.
 */
export async function writeFakeApplication(
	root: string,
	module?: string,
	choices = '',
): Promise<string> {
	const bootstrap = join(root, 'node_modules/@getstrata/bootstrap');

	await ownDirectory(join(root, 'node_modules'));
	await ownDirectory(join(root, 'node_modules/@getstrata'));
	// Never write through a link into the repository's own packages.
	await rm(bootstrap, { recursive: true, force: true });
	await mkdir(bootstrap, { recursive: true });
	await mkdir(join(root, 'src'), { recursive: true });
	await writeFile(
		join(bootstrap, 'package.json'),
		JSON.stringify({
			name: '@getstrata/bootstrap',
			type: 'module',
			exports: { './application': './application.js' },
		}),
	);
	// The command line takes bootstrap from beside the application's framework package.
	const published = join(root, 'node_modules/@getstrata/framework');

	await rm(published, { recursive: true, force: true });
	await mkdir(published, { recursive: true });
	await writeFile(
		join(published, 'package.json'),
		JSON.stringify({
			name: '@getstrata/framework',
			version,
			type: 'module',
			exports: { './application': './application.js' },
		}),
	);
	await writeFile(join(published, 'application.js'), 'export {};\n');
	await writeFile(
		join(bootstrap, 'application.js'),
		`import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function serveApplication(start) {
  await start();
}

export async function buildApplication(application, { root }) {
  const start = application.boot;
  const server = join(root, 'server.ts');

  return {
    ...application,
    boot: async (options) => {
      if (options.mode === 'http' && existsSync(server)) {
        return import(pathToFileURL(server).href);
      }
      const seed = (run) => run({ environment: options.environment });
      return { seed, ...(await start({ migrate: false, ...options })) };
    },
    loadModules: application.loadAppModules ?? (() => []),
  };
}
`,
	);

	// A tsconfig that maps the framework to its source must give the stand-in instead.
	const tsconfig = Bun.file(join(root, 'tsconfig.json'));

	if (await tsconfig.exists()) {
		const config = await tsconfig.json();

		const paths = config.compilerOptions?.paths;

		if (paths) {
			paths['@getstrata/bootstrap/application'] = [join(bootstrap, 'application.js')];
			paths['@getstrata/framework/application'] = [join(published, 'application.js')];
			await writeFile(join(root, 'tsconfig.json'), JSON.stringify(config));
		}
	}

	// An application with pages keeps them in resources/js.
	if (choices.includes('react')) {
		await mkdir(join(root, 'resources/js'), { recursive: true });
	}

	const entry = join(root, 'src/app.ts');

	const path = join(root, module ?? 'application.ts');

	if (!module) {
		await writeFile(path, 'export {};\n');
	}

	const specifier = relative(join(root, 'src'), path);

	const local = specifier.startsWith('.') ? specifier : `./${specifier}`;

	const own = path === entry ? await Bun.file(entry).text() : '';

	await writeFile(
		entry,
		`${own}
import * as application from ${JSON.stringify(local)};
export * from ${JSON.stringify(local)};
export default ${path === entry ? 'application' : `{ ...application, ${choices} }`};
`,
	);

	return entry;
}
