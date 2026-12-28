import { forwardAddress } from '../devForwarder.ts';
import { runDevServer } from '../devServer.ts';
import { SERVER_ENTRY } from '../spawnBun.ts';
import { startTypecheck } from '../typecheck.ts';
import type { CommandInput, StrataAppConfig } from '../types.ts';

import { migrate } from './migrate.ts';

/** A custom server entry may never report that it listens; the check then starts after this. */
const READY_TIMEOUT_MS = 10_000;

async function run(
	app: StrataAppConfig,
	{ options, environment }: CommandInput,
	launch = runDevServer,
	typecheck = startTypecheck,
	readyTimeoutMs = READY_TIMEOUT_MS,
): Promise<void> {
	const watching = environment.STRATA_WATCH;

	if (watching && watching !== 'poll') {
		throw new Error('STRATA_WATCH must be poll, or unset to use file events.');
	}

	if (options.migrate) {
		await migrate(app, { args: {}, rest: [], options: {}, environment });
	}

	// The compiler competes with the server's start, so it waits until the server listens.
	let pending = !options['no-typecheck'];

	let checking: ReturnType<typeof typecheck>;

	const check = () => {
		if (pending) {
			pending = false;
			checking = typecheck(app.root);
		}
	};

	const fallback = setTimeout(check, readyTimeoutMs);

	let code: number;

	try {
		// The launcher sets STRATA_SUPERVISOR_PID, by which the server notices this wrapper's death,
		// even by SIGKILL, and stops through its graceful shutdown. Bun's --no-orphans would kill
		// the server before it drains.
		code = await launch(app.root, [SERVER_ENTRY], {
			ready: check,
			forward: forwardAddress(environment),
			poll: watching === 'poll',
		});
	} finally {
		pending = false;
		clearTimeout(fallback);
		await checking?.stop();
	}

	if (code !== 0) {
		process.exitCode = code;
	}
}

export { run };
