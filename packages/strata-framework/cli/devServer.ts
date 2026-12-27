import { join } from 'node:path';
import { parseEnv } from 'node:util';

import { resolveSupervisorPid } from '#core/lifecycle/gracefulShutdown';

import { createDevForwarder, type ForwardAddress } from './devForwarder.ts';
import { type BunChild, onStopRequest, startBunChild } from './spawnBun.ts';
import { ENVIRONMENT_FILES, watchApplication } from './watchApplication.ts';

/**
 * How long a changed file waits for the requests the server already has: one it has not begun
 * would be refused by a server that is stopping. The rest it finishes as it stops.
 */
const SETTLE_MS = 100;

interface DevServerOptions {
	/** Own this address and hold requests while the server behind it restarts. */
	readonly forward?: ForwardAddress;
	/** Called when a server listens, or ends without having done so. */
	readonly ready?: () => void;
	/** Poll the files for changes. */
	readonly poll?: boolean;
}

/** What the environment files say now. */
async function fileValues(root: string): Promise<Record<string, string | undefined>> {
	const values: Record<string, string | undefined> = {};

	for (const file of ENVIRONMENT_FILES) {
		const text = await Bun.file(join(root, file))
			.text()
			.catch(() => '');

		Object.assign(values, parseEnv(text));
	}

	return values;
}

/** Runs the server, and a new one for each change, until it exits cleanly or a stop request. */
async function runDevServer(
	root: string,
	args: readonly string[],
	{ forward, ready, poll }: DevServerOptions = {},
): Promise<number> {
	const original = await fileValues(root);

	/**
	 * This process's environment without each value that it has from an environment file and that
	 * has changed there since, so that the next server reads the new one.
	 */
	const inherited = async () => {
		const current = await fileValues(root);

		return Object.fromEntries(
			Object.entries(process.env).filter(
				([name, value]) => original[name] !== value || current[name] === value,
			),
		);
	};

	const forwarder = forward && (await createDevForwarder(forward));

	let child: BunChild | undefined;

	let changes = 0;

	let stopping = false;

	let wake = () => {};

	let failure: { error: unknown } | undefined;

	const release = onStopRequest(
		resolveSupervisorPid(process.env, process.ppid),
		(signal) => {
			stopping = true;
			wake();
			// Also a child started after the runner's loss, which cannot notice it itself.
			void child?.stop(signal);
		},
		// A running child is killed by its own relay, which then exits.
		() => {
			if (!child) {
				process.exit(1);
			}
		},
	);

	try {
		const unwatch = await watchApplication(
			root,
			() => {
				changes++;
				wake();
				const changed = child;

				if (!forwarder) {
					void changed?.stop();

					return;
				}

				forwarder.hold();
				void forwarder.settled(SETTLE_MS).then(() => changed?.stop());
			},
			{
				poll,
				failed: (error) => {
					failure ??= { error };
					stopping = true;
					wake();
					void child?.stop();
				},
			},
		);

		let code = 0;

		try {
			for (;;) {
				// A port of its own, so nothing reaches the server that is stopping.
				const address = forwarder && {
					HOST: '127.0.0.1',
					PORT: String(await forwarder.next()),
					STRATA_DEV_PORT: String(forwarder.port),
				};

				const environment = { ...(await inherited()), ...address };

				// A stop request, also one that arrived while the port was chosen, starts no server.
				if (stopping) {
					break;
				}

				// The server reads the files when it starts, so only a later change concerns it.
				const started = changes;

				child = startBunChild(args, { cwd: root, environment, ready });
				code = await child.exited;
				child = undefined;
				ready?.();

				if (changes === started && !stopping) {
					if (code === 0) {
						break;
					}

					forwarder?.fail();
					console.error(
						'Development server stopped. Waiting for an application file change to restart.',
					);
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
				}
			}
		} finally {
			unwatch();
		}

		if (failure) {
			throw failure.error;
		}

		return code;
	} finally {
		release();
		await forwarder?.close();
	}
}

export { runDevServer };
