/** `bun strata db:seed`: the development seed, or a named seeder of src/db/seeders. */
import { realpathSync } from 'node:fs';
import { join } from 'node:path';

import { seederScaffold } from '../scaffold/makeApplication.ts';
import type { CommandInput, StrataAppConfig } from '../types.ts';

import { assertDevelopment } from './development.ts';
import { seedEntry } from './migrate.ts';

async function run(app: StrataAppConfig, { args, options, environment }: CommandInput) {
	assertDevelopment('db:seed', environment);

	const name = args['Group/Name'];

	if (name === '') {
		throw new Error('db:seed accepts one nonempty seeder name or no arguments.');
	}

	const workspace = options.workspace === undefined ? undefined : String(options.workspace);

	if (workspace !== undefined && !/^[1-9]\d*$/.test(workspace)) {
		throw new Error('--workspace must be a positive integer.');
	}

	let file: string | undefined;

	if (name !== undefined) {
		file = join(realpathSync(app.root), ...seederScaffold(name).segments);

		if (realpathSync(file) !== file) {
			throw new Error('Seeder paths cannot include symbolic links.');
		}
	}

	const seed = await seedEntry(app, file);

	await seed(environment, workspace === undefined ? undefined : Number(workspace));
}

export { run };
