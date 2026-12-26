import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** The directory of the package that holds `file`. */
function packageOf(file: string): string {
	let directory = dirname(file);

	while (!existsSync(join(directory, 'package.json'))) {
		directory = dirname(directory);
	}

	return directory;
}

/** Whether the project at or above `directory` installed `name`. */
function isInstalled(name: string, directory: string): boolean {
	const parent = dirname(directory);

	return (
		existsSync(join(directory, 'node_modules', name)) ||
		(parent !== directory && isInstalled(name, parent))
	);
}

/**
 * The command line of the framework the application at `root` installed, when that is another copy
 * than this one: two copies do not accept each other's applications, so the application's runs.
 */
function applicationCli(root: string): string | undefined {
	// Resolving a package that is not installed would make Bun fetch one.
	if (!isInstalled('@getstrata/framework', root)) {
		return undefined;
	}

	const theirs = packageOf(Bun.resolveSync('@getstrata/framework/application', root));

	return theirs === packageOf(import.meta.path) ? undefined : join(theirs, 'dist/cli/cli.js');
}

export { applicationCli };
