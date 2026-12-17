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

	// STRATA_SUPERVISOR_PID lets the server notice this wrapper's death, even by SIGKILL, and
	// stop through its graceful shutdown. Bun's --no-orphans would kill it before it drains.
	const args = [...(app.preload ? ['--preload', app.preload] : []), '--watch', app.server];

	const code = await launch(app, args);

	if (code !== 0) {
		process.exitCode = code;
	}
}

export { devCommand };
