import {
	createBunChildSupervisor,
	type BunChildSupervisor,
	type ParentSignal,
} from './bunChildResource.ts';
import { type DevDiscoveryWatcher, watchDevDiscovery } from './devDiscovery.ts';
import type { StrataAppConfig } from './types.ts';

/** Restart only after the previous child's resources and signal relays have joined. */
async function runDevServer(app: StrataAppConfig, args: readonly string[]): Promise<number> {
	const controller = new AbortController();

	let watcher: DevDiscoveryWatcher | undefined;

	let child: BunChildSupervisor | undefined;

	let generation = 0;

	let stopping = false;

	let firstSignal: ParentSignal | undefined;

	let primary: { error: unknown } | undefined;

	let discoveryFailure: { error: unknown } | undefined;

	let code = 0;

	const stopReadyChild = () => {
		if (child?.application.state.phase === 'ready') {
			void child.application.stop({ reason: 'DEV_RESTART' });
		}
	};

	const signal = (received: ParentSignal) => {
		if (firstSignal) {
			// An active child's supervisor owns forced delivery. There is no child in a gap.
			if (!child || child.application.state.phase === 'stopped') {
				process.exit(1);
			}

			return;
		}

		firstSignal = received;
		stopping = true;
		controller.abort();

		if (child?.application.state.phase === 'ready') {
			void child.application.stop({ reason: received });
		}
	};

	const sigint = () => signal('SIGINT');

	const sigterm = () => signal('SIGTERM');

	process.on('SIGINT', sigint);
	process.on('SIGTERM', sigterm);

	try {
		watcher = await watchDevDiscovery(
			app,
			() => {
				generation++;
				stopReadyChild();
			},
			controller.signal,
		);

		void watcher.completion.catch((error: unknown) => {
			discoveryFailure = { error };
			stopping = true;
			stopReadyChild();
		});

		while (!stopping) {
			const observed = generation;

			const owned = createBunChildSupervisor(app, args);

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

			if (generation === observed) {
				break;
			}
		}
	} catch (error) {
		primary = { error };
	} finally {
		stopping = true;
		controller.abort();
		await watcher?.close();
		process.off('SIGTERM', sigterm);
		process.off('SIGINT', sigint);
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
