import type { TransportDefinition } from '../../contracts/application';
import { assertServiceToken, type ServiceToken } from '../../contracts/token';
import { appLogger, type LogWriter, runWithLogger } from '../../logging/logger';

import type { SqlOutbox } from './index';

interface OutboxWorkerTransport {
	readonly transport: TransportDefinition;
	/** Begin polling and return the completion promise, which settles when the worker exits. */
	start(): Promise<void>;
	/** Stop taking deliveries; settles once the deliveries in hand have ended. */
	stop(): Promise<void>;
	readonly completion: Promise<void>;
}

/** One application resource owns actual polling; SQL/pins remain in the canonical graph. */
function createOutboxWorkerTransport(
	token: ServiceToken<SqlOutbox>,
	options: Readonly<{
		pollMs?: number;
		concurrency?: number;
		name?: string;
		logger?: LogWriter;
	}> = {},
): OutboxWorkerTransport {
	assertServiceToken(token);
	const name = options.name ?? 'outbox.worker';

	const { pollMs = 1000, concurrency = 1 } = options;

	if (
		!name.trim() ||
		[pollMs, concurrency].some((value) => !Number.isSafeInteger(value) || value < 1)
	) {
		throw new TypeError('Invalid outbox worker configuration.');
	}

	const controller = new AbortController();

	let applicationSignal: AbortSignal | undefined;

	let outbox: SqlOutbox | undefined;

	let acquired = false;

	let running: Promise<void> | undefined;

	let settled = false;

	let resolve!: () => void;

	let reject!: (error: unknown) => void;

	const completion = new Promise<void>((yes, no) => {
		resolve = yes;
		reject = no;
	});

	void completion.catch(() => {});
	function complete(error?: { value: unknown }): void {
		if (settled) {
			return;
		}

		settled = true;

		if (error) {
			reject(error.value);
		} else {
			resolve();
		}
	}

	async function stop(): Promise<void> {
		controller.abort();

		if (running) {
			await running;
		} else {
			complete();
		}
	}

	return Object.freeze<OutboxWorkerTransport>({
		completion,
		transport: {
			name,
			async setup(scope) {
				const selected = scope.resolve(token);

				applicationSignal = scope.signal;
				await scope.acquire({
					name,
					open: () => {
						outbox = selected;
						acquired = true;

						return { ok: true, value: selected };
					},
					stop: () => {
						controller.abort();
					},
					drain: stop,
					close: () => {
						acquired = false;
						outbox = undefined;

						if (!running) {
							complete();
						}
					},
				});
			},
		},
		start() {
			if (running) {
				return running;
			}

			if (!acquired || !outbox || controller.signal.aborted) {
				return Promise.reject(new Error('Outbox worker is not available for admission.'));
			}

			const selected = outbox;

			running = Promise.resolve().then(() =>
				controller.signal.aborted || applicationSignal?.aborted
					? undefined
					: runWithLogger(options.logger ?? appLogger, () =>
							selected.work({ signal: controller.signal, pollMs, concurrency }),
						),
			);
			void running.then(
				() => complete(),
				(error) => complete({ value: error }),
			);

			return running;
		},
		stop,
	});
}

export type { OutboxWorkerTransport };
export { createOutboxWorkerTransport };
