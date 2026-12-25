/** What `bun strata start` and `bun strata dev` run, in the application root. */
import { importApplicationFile } from '@getstrata/bootstrap/discovery';

import { bootstrapOf } from './loadApplication.ts';

const root = process.cwd();

const { buildApplication, serveApplication } = await bootstrapOf(root);

// A boot failure, a broken src/app.ts included, prints its message and exits with status 1.
await serveApplication(
	async () => {
		const entry: object = await importApplicationFile(root, 'src/app.ts', process.env);

		return (await buildApplication(Reflect.get(entry, 'default'), { root })).boot({
			mode: 'http',
		});
	},
	{ exitOnFailure: true },
);
