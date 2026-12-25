import { createShutdownSignalPolicy } from '@getstrata/core/lifecycle/gracefulShutdown';

import {
	type BunChildSupervisor,
	createBunChildSupervisor,
	defaultSupervision,
	type NativeHost,
	type ParentSignal,
	type SignalHost,
} from './bunChildResource.ts';
import { type DevDiscoveryWatcher, watchDevDiscovery } from './devDiscovery.ts';
import { createDevForwarder, type DevForwarder, type ForwardAddress } from './devForwarder.ts';
import type { StrataAppConfig } from './types.ts';

/**
 * How long a changed file waits for the requests the server already has: one it has not begun
 * would be refused by a server that is stopping. The rest it finishes as it stops.
 */
const SETTLE_MS = 100;

interface DevHost extends NativeHost {
	readonly watch?: typeof watchDevDiscovery;
	/** Own this address and hold requests while the server behind it restarts. */
	readonly forward?: ForwardAddress;
	readonly settleMs?: number;
}

/** Restart only after the previous child's resources and signal relays have joined. */
async function runDevServer(
	app: StrataAppConfig,
	args: readonly string[],
	host: DevHost = {},
): Promise<number> {
	const signals: SignalHost = host.signals ?? process;

	const watch = host.watch ?? watchDevDiscovery;

	const exit = host.exit ?? process.exit.bind(process);

	const controller = new AbortController();

	let watcher: DevDiscoveryWatcher | undefined;

	let child: BunChildSupervisor | undefined;

	let forwarder: DevForwarder | undefined;

	let generation = 0;

	let resume: (() => void) | undefined;

	const wake = () => resume?.();

	let stopping = false;

	let firstSignal: ParentSignal | undefined;

	let primary: { error: unknown } | undefined;

	let discoveryFailure: { error: unknown } | undefined;

	let code = 0;

	const stopReadyChild = (selected: BunChildSupervisor | undefined) => {
		if (selected?.application.state.phase === 'ready') {
			void selected.application.stop({ reason: 'DEV_RESTART' });
		}
	};

	const classifySignal = createShutdownSignalPolicy(host.now);

	const signal = (received: ParentSignal) => {
		const decision = classifySignal();

		if (decision === 'repeat') {
			return;
		}

		if (decision === 'force') {
			// An active child's supervisor owns forced delivery. There is no child in a gap.
			if (!child || child.application.state.phase === 'stopped') {
				exit(1);
			}

			return;
		}

		firstSignal = received;
		stopping = true;
		controller.abort();
		wake();

		if (child?.application.state.phase === 'ready') {
			void child.application.stop({ reason: received });
		}
	};

	const sigint = () => signal('SIGINT');

	const sigterm = () => signal('SIGTERM');

	try {
		signals.on('SIGINT', sigint);
		signals.on('SIGTERM', sigterm);

		if (host.forward) {
			forwarder = await createDevForwarder(host.forward);
		}

		watcher = await watch(
			app,
			() => {
				generation++;
				wake();

				if (!forwarder) {
					stopReadyChild(child);

					return;
				}

				const changed = child;

				forwarder.hold();
				void forwarder.settled(host.settleMs ?? SETTLE_MS).then(() => stopReadyChild(changed));
			},
			controller.signal,
		);

		void watcher.completion.catch((error: unknown) => {
			discoveryFailure = { error };
			stopping = true;
			wake();
			stopReadyChild(child);
		});

		while (!stopping) {
			const observed = generation;

			const owned = createBunChildSupervisor(
				app,
				args,
				forwarder
					? {
							...host,
							// A port of its own, so nothing reaches the server that is stopping.
							env: {
								HOST: '127.0.0.1',
								PORT: String(await forwarder.next()),
								STRATA_DEV_PORT: String(forwarder.port),
							},
						}
					: host,
			);

			child = owned;
			const running = owned.run();

			// A discovery edit during boot is remembered, without cancelling partial startup.
			void owned.application.start().then(
				() => {
					if (stopping || generation !== observed) {
						void owned.application.stop({ reason: firstSignal ?? 'DEV_RESTART' });
					}
				},
				() => {},
			);

			code = await running;
			child = undefined;
			// A server that ended without listening has finished starting too.
			host.ready?.();

			if (generation === observed && !stopping) {
				if (!app.server || code === 0) {
					break;
				}

				forwarder?.fail();
				console.error(
					'Development server stopped. Waiting for an application file change to restart.',
				);
				const {
					supervisorPid,
					parentPid,
					every: monitorParent,
				} = host.supervision ?? defaultSupervision();

				const edited = new Promise<void>((done) => {
					resume = done;
				});

				const stopMonitoring =
					supervisorPid === undefined
						? undefined
						: monitorParent(() => {
								if (parentPid() !== supervisorPid) {
									signal('SIGTERM');
								}
							});

				try {
					await edited;
				} finally {
					stopMonitoring?.();
					resume = undefined;
				}
			}
		}
	} catch (error) {
		primary = { error };
	} finally {
		stopping = true;
		controller.abort();
		try {
			await watcher?.close();
			await forwarder?.close();
		} finally {
			signals.off('SIGTERM', sigterm);
			signals.off('SIGINT', sigint);
		}
	}

	if (primary && discoveryFailure && primary.error !== discoveryFailure.error) {
		throw new AggregateError([primary.error, discoveryFailure.error], 'Dev server failed.');
	}

	if (primary) {
		throw primary.error;
	}

	if (discoveryFailure) {
		throw discoveryFailure.error;
	}

	return code;
}

export { runDevServer };
