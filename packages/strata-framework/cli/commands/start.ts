import { SERVER_ENTRY, spawnBun } from '../spawnBun.ts';
import type { CommandInput, StrataAppConfig } from '../types.ts';

import { migrate } from './migrate.ts';

async function run(
	app: StrataAppConfig,
	{ options, environment }: CommandInput,
	launch = spawnBun,
): Promise<void> {
	if (options.migrate) {
		await migrate(app, { args: {}, rest: [], options: {}, environment });
	}

	// STRATA_SUPERVISOR_PID lets the server notice this wrapper's death, even by SIGKILL, and
	// stop through its graceful shutdown. Bun's --no-orphans would kill it before it drains.
	const code = await launch(app, [SERVER_ENTRY]);

	if (code !== 0) {
		process.exitCode = code;
	}
}

export { run };
