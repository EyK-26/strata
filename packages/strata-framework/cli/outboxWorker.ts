import type { Application } from '#core/contracts/application';
import type { OutboxWorkerTransport } from '#core/events/outbox/index';

import { type LongCommandProcess, runLongCommand, stopApplication } from './longCommand';

interface OutboxWorkerApplication {
	readonly application: Application;
	readonly config?: { readonly shutdownTimeoutMs: number };
	readonly outboxWorker: OutboxWorkerTransport;
}

interface OutboxWorkerOptions extends LongCommandProcess {
	readonly boot: () => OutboxWorkerApplication | Promise<OutboxWorkerApplication>;
}

function runOutboxWorkerCommand(options: OutboxWorkerOptions): Promise<void> {
	let app: OutboxWorkerApplication | undefined;

	return runLongCommand('outbox:work', {
		...options,
		ownerTimeoutMs: () => app?.config?.shutdownTimeoutMs,
		work: async (stopping) => {
			app = await options.boot();

			if (stopping.aborted) {
				return;
			}

			const { outboxWorker } = app;

			// The command waits for `start()`, which also reports how the worker stopped.
			stopping.addEventListener('abort', () => void outboxWorker.stop().catch(() => {}));
			console.log(
				'[outbox:work] Starting SQL outbox polling; idle until deliveries are available.',
			);

			try {
				await outboxWorker.start();
			} finally {
				console.log('[outbox:work] Polling stopped.');
			}
		},
		close: async () => {
			if (app) {
				await stopApplication(app.application);
			}
		},
	});
}

export type { OutboxWorkerOptions };
export { runOutboxWorkerCommand };
