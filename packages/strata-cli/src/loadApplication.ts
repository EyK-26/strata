import { existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { ComposedApplication } from '@getstrata/bootstrap/application';

import type { StrataAppConfig } from './types.ts';

type Bootstrap = typeof import('@getstrata/bootstrap/application');

function isInstalled(directory: string): boolean {
	const parent = dirname(directory);

	return (
		existsSync(join(directory, 'node_modules/@getstrata/bootstrap')) ||
		(parent !== directory && isInstalled(parent))
	);
}

/** The framework the application itself imports, so that both share one instance. */
async function bootstrapOf(root: string): Promise<Bootstrap> {
	// Resolving a package that is not installed would make Bun fetch one.
	return isInstalled(root)
		? import(pathToFileURL(Bun.resolveSync('@getstrata/bootstrap/application', root)).href)
		: import('@getstrata/bootstrap/application');
}

/** The application of `src/app.ts`, ready to boot, check and migrate. */
async function loadApplication(app: StrataAppConfig): Promise<ComposedApplication> {
	if (!app.application) {
		throw new Error(
			`No src/app.ts in ${app.root} or any parent directory. Run this inside a Strata application.`,
		);
	}

	const { importApplicationFile } = await import('@getstrata/bootstrap/discovery');

	// A file that does not load is named, with the line, like any discovered one.
	const entry: object = await importApplicationFile(
		app.root,
		relative(app.root, app.application),
		process.env,
	);

	const { buildApplication } = await bootstrapOf(app.root);

	return buildApplication(Reflect.get(entry, 'default'), { root: app.root });
}

export { bootstrapOf, loadApplication };
