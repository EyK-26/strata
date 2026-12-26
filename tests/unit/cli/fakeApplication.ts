import { mock } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import * as bootstrap from '#bootstrap/application';

import * as fake from './fakeBootstrap';

const FAKE = join(import.meta.dir, 'fakeBootstrap.ts');

const ENTRY = join(import.meta.dir, '../../../src/bootstrap/application.ts');

/** The command line's files that load the bootstrap entry, in this checkout or an installed copy. */
const LOADERS = /[\\/]cli[\\/](loadApplication|serveEntry)\.ts$/;

/** Taken before any mock replaces the entry's exports. */
const genuine = { ...bootstrap };

/** Marks a directory as a stand-in application, and preloads the processes started in it. */
const MARKER = 'fake-bootstrap.js';

/**
 * In this process the entry is mocked, and composes every other application for real. A process
 * the command line starts in the application reads its bunfig.toml, which gives the command line's
 * own imports the stand-in and leaves the application's imports alone.
 */
async function installFakeBootstrap(root: string): Promise<void> {
	mock.module(ENTRY, () => ({
		...genuine,
		buildApplication: (...args: Parameters<typeof genuine.buildApplication>) =>
			existsSync(join(args[1]?.root ?? '', MARKER))
				? Reflect.apply(fake.buildApplication, undefined, args)
				: genuine.buildApplication(...args),
	}));
	await writeFile(join(root, 'bunfig.toml'), `preload = ["./${MARKER}"]\n`);
	await writeFile(
		join(root, MARKER),
		`Bun.plugin({
  name: 'fake-bootstrap',
  setup(build) {
    build.onLoad({ filter: ${LOADERS} }, async ({ path }) => ({
      contents: (await Bun.file(path).text()).replaceAll(
        "'#bootstrap/application'",
        ${JSON.stringify(JSON.stringify(FAKE))},
      ),
      loader: 'ts',
    }));
  },
});
`,
	);
}

/**
 * A stand-in application for the CLI. `module`, relative to the root, exports by name what a
 * command runs, and a server.ts at the root is what `start` and `dev` run. A stand-in for the
 * framework's bootstrap entry hands those back as a composed definition. `choices` are properties of
 * the definition src/app.ts exports.
 */
export async function writeFakeApplication(
	root: string,
	module?: string,
	choices = '',
): Promise<string> {
	await mkdir(join(root, 'src'), { recursive: true });
	await installFakeBootstrap(root);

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
