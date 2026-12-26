import { relative } from 'node:path';

import type { ComposedApplication } from '#bootstrap/application';

import type { StrataAppConfig } from './types.ts';

/** The application of `src/app.ts`, ready to boot, check and migrate. */
async function loadApplication(app: StrataAppConfig): Promise<ComposedApplication> {
	if (!app.application) {
		throw new Error(
			`No src/app.ts in ${app.root} or any parent directory. Run this inside a Strata application.`,
		);
	}

	const { buildApplication } = await import('#bootstrap/application');

	const { importApplicationFile } = await import('#bootstrap/discovery');

	// A file that does not load is named, with the line, like any discovered one.
	const entry: object = await importApplicationFile(
		app.root,
		relative(app.root, app.application),
		process.env,
	);

	return buildApplication(Reflect.get(entry, 'default'), { root: app.root });
}

export { loadApplication };
