import { join } from 'node:path';

import { generatedApplication } from './generatedApplication';

/** Run a generated application's demo seed as `strata db:seed` does, against `environment`. */
export async function seedGeneratedApp(
	app: string,
	environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<void> {
	const application = await generatedApplication(app);

	const { default: seed } = await import(join(app, 'src/db/seed.ts'));

	const boot = await application.boot({ mode: 'command', environment });

	try {
		if (boot.mode !== 'command') {
			throw new Error('Seeding needs a command boot.');
		}

		await boot.seed(seed);
	} finally {
		await boot.application.stop();
	}
}
