import { forwardAddress } from '../devForwarder.ts';
import { runDevServer } from '../devServer.ts';
import { startTypecheck } from '../typecheck.ts';
import type { StrataAppConfig } from '../types.ts';

import { migrateCommand } from './migrate.ts';

/** A custom server entry may never report that it listens; the check then starts after this. */
const READY_TIMEOUT_MS = 10_000;

async function devCommand(
	app: StrataAppConfig,
	options: string[] = [],
	launch = runDevServer,
	typecheck = startTypecheck,
	readyTimeoutMs = READY_TIMEOUT_MS,
): Promise<void> {
	if (options.some((arg) => arg !== '--migrate' && arg !== '--no-typecheck')) {
		throw new Error('dev supports only --migrate and --no-typecheck.');
	}

	if (!app.server) {
		throw new Error('No src/app.ts here. Run this inside a Strata application.');
	}

	if (options.includes('--migrate')) {
		await migrateCommand(app, []);
	}

	// STRATA_SUPERVISOR_PID lets the server notice this wrapper's death, even by SIGKILL, and
	// stop through its graceful shutdown. Bun's --no-orphans would kill it before it drains.
	const args = [app.server];

	// The compiler competes with the server's start, so it waits until the server listens.
	let pending = !options.includes('--no-typecheck');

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
		code = await launch(app, args, { ready: check, forward: forwardAddress(process.env) });
	} finally {
		pending = false;
		clearTimeout(fallback);
		await checking?.stop();
	}

	if (code !== 0) {
		process.exitCode = code;
	}
}

export { devCommand };
