/**
 * Where a generated application starts. Scripts and end-to-end tests load it through this module,
 * so a change to the generated layout is made here.
 */
import { join, posix } from 'node:path';

/** The file that declares the application and exports its boot functions. */
const APPLICATION_ENTRY = 'src/bootstrap/createApp.ts';

/** How a module in `directory`, relative to the application root, imports the entry. */
function applicationSpecifier(directory = '.'): string {
	const path = posix.relative(directory, APPLICATION_ENTRY);

	return path.startsWith('.') ? path : `./${path}`;
}

/** The entry's exports, loaded into this process. */
function importApplication(root: string) {
	return import(join(root, APPLICATION_ENTRY));
}

export { APPLICATION_ENTRY, applicationSpecifier, importApplication };
