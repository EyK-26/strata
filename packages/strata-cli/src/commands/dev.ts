import { runDevServer } from '../devServer.ts';
import type { StrataAppConfig } from '../types.ts';

import { migrateCommand } from './migrate.ts';

async function devCommand(
	app: StrataAppConfig,
	options: string[] = [],
	launch = runDevServer,
): Promise<void> {
	if (options.some((arg) => arg !== '--migrate')) {
		throw new Error('dev supports only --migrate.');
	}

	if (!app.server) {
		throw new Error(
			'No server entry found. Add src/bootstrap/server.ts or set server in strata.config.ts.',
		);
	}

	if (options.includes('--migrate')) {
		await migrateCommand(app, []);
	}

	// The server exits when this wrapper dies, even by SIGKILL, instead of serving orphaned.
	const args = [
		'--no-orphans',
		...(app.preload ? ['--preload', app.preload] : []),
		'--watch',
		app.server,
	];

	const code = await launch(app, args);

	if (code !== 0) {
		process.exitCode = code;
	}
}

export { devCommand };
