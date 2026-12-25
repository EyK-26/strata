import { existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { ComposedApplication } from '@getstrata/bootstrap/application';
import { dependsOnPackage } from '@getstrata/core/runtime/appEnv';

import type { StrataAppConfig } from './types.ts';

type Bootstrap = typeof import('@getstrata/bootstrap/application');

type PageBuild = typeof import('@getstrata/bootstrap/react/build');

/** Whether the project at or above `directory` installed `name`. */
function isInstalled(name: string, directory: string): boolean {
	const parent = dirname(directory);

	return (
		existsSync(join(directory, 'node_modules', name)) ||
		(parent !== directory && isInstalled(name, parent))
	);
}

async function versionOf(manifest: string): Promise<string> {
	return String((await Bun.file(manifest).json()).version);
}

/**
 * The directory of the application's framework package, whose dependencies are what the
 * application runs: an isolated install lists no other copy at its root.
 */
async function frameworkOf(root: string): Promise<string> {
	let directory = dirname(Bun.resolveSync('@getstrata/framework/application', root));

	while (!existsSync(join(directory, 'package.json'))) {
		directory = dirname(directory);
	}

	const framework = await versionOf(join(directory, 'package.json'));

	const cli = await versionOf(join(import.meta.dir, '../package.json'));

	if (framework !== cli) {
		const newer = Bun.semver.order(framework, cli) > 0 ? framework : cli;

		// Two versions load two copies of core, and neither accepts the other's application.
		throw new Error(
			`@getstrata/framework is ${framework} and @getstrata/cli is ${cli}, which release together: run "bun add @getstrata/framework@${newer} @getstrata/cli@${newer}".`,
		);
	}

	return directory;
}

/**
 * Where the application's bootstrap package resolves from, so that the application and the command
 * line share one instance; undefined for the command line's own. Every command that needs the
 * application asks here, which is where a framework package of another version is refused.
 */
async function bootstrapDirectory(root: string): Promise<string | undefined> {
	if (dependsOnPackage(root, '@getstrata/framework')) {
		return frameworkOf(root);
	}

	// Resolving a package that is not installed would make Bun fetch one.
	return isInstalled('@getstrata/bootstrap', root) ? root : undefined;
}

function moduleAt(name: string, from: string): string {
	return pathToFileURL(Bun.resolveSync(name, from)).href;
}

/** The application entry of the framework the application runs. */
async function bootstrapOf(root: string): Promise<Bootstrap> {
	const from = await bootstrapDirectory(root);

	return from
		? import(moduleAt('@getstrata/bootstrap/application', from))
		: import('@getstrata/bootstrap/application');
}

/** The page build of the framework the application runs, which its server checks pages against. */
async function pageBuildOf(root: string): Promise<PageBuild> {
	const from = await bootstrapDirectory(root);

	return from
		? import(moduleAt('@getstrata/bootstrap/react/build', from))
		: import('@getstrata/bootstrap/react/build');
}

/** The application of `src/app.ts`, ready to boot, check and migrate. */
async function loadApplication(app: StrataAppConfig): Promise<ComposedApplication> {
	if (!app.application) {
		throw new Error(
			`No src/app.ts in ${app.root} or any parent directory. Run this inside a Strata application.`,
		);
	}

	// Before the application is read, so that a version mismatch is what gets reported.
	const { buildApplication } = await bootstrapOf(app.root);

	const { importApplicationFile } = await import('@getstrata/bootstrap/discovery');

	// A file that does not load is named, with the line, like any discovered one.
	const entry: object = await importApplicationFile(
		app.root,
		relative(app.root, app.application),
		process.env,
	);

	return buildApplication(Reflect.get(entry, 'default'), { root: app.root });
}

export { bootstrapOf, loadApplication, pageBuildOf };
