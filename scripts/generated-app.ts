/**
 * Where a generated application starts. Scripts and end-to-end tests load it through this module,
 * so a change to the generated layout is made here.
 */
import { copyFileSync } from 'node:fs';
import { join, posix } from 'node:path';

/**
 * The composed application of the generated src/app.ts, for code that boots it in process. A
 * generator writes it, with `writeComposition`, beside the application's own files.
 */
const APPLICATION_ENTRY = 'src/composition.ts';

/** Adds src/composition.ts and the server entry src/serve.ts to a generated application. */
function writeComposition(root: string): string {
	for (const file of ['composition.ts', 'serve.ts']) {
		copyFileSync(join(import.meta.dir, `../tests/fixtures/${file}.txt`), join(root, 'src', file));
	}

	return root;
}

/** How a module in `directory`, relative to the application root, imports the entry. */
function applicationSpecifier(directory = '.'): string {
	const path = posix.relative(directory, APPLICATION_ENTRY);

	return path.startsWith('.') ? path : `./${path}`;
}

/** The entry's exports, loaded into this process. */
function importApplication(root: string) {
	return import(join(root, APPLICATION_ENTRY));
}

export { APPLICATION_ENTRY, applicationSpecifier, importApplication, writeComposition };
