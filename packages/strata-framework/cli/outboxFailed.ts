import { parseArgs } from 'node:util';

import type { OutboxCommandOperations } from '#bootstrap/application';
import type { Application } from '#core/contracts/application';
import { MAX_FAILED_OUTBOX_DELIVERIES } from '#core/events/outbox/index';

import type { StrataCommand } from './types';

interface OutboxCommandApplication {
	readonly application: Application;
	readonly outboxOperations?: OutboxCommandOperations;
}

type OutboxFailedBoot = () => OutboxCommandApplication | Promise<OutboxCommandApplication>;

const IDENTIFIER_LETTERS = 'of letters, digits, "-", "_", "." and ":"';

const isEventId = (value: string | undefined): value is string =>
	/^[-\w.:]{1,64}$/.test(value ?? '');

const isListenerName = (value: string | undefined): value is string =>
	/^[-\w.:]{1,128}$/.test(value ?? '');

/** The largest unit that fits: "3 d", "5 h" or "12 min". */
function age(milliseconds: number): string {
	const minutes = Math.floor(milliseconds / 60_000);

	return minutes >= 1_440
		? `${Math.floor(minutes / 1_440)} d`
		: minutes >= 60
			? `${Math.floor(minutes / 60)} h`
			: `${minutes} min`;
}

async function withOutboxApplication(
	boot: OutboxFailedBoot,
	work: (operations: OutboxCommandOperations) => Promise<void>,
): Promise<void> {
	const app = await boot();

	const errors: unknown[] = [];

	try {
		if (!app.outboxOperations) {
			throw new Error('Outbox commands require an application-owned outbox operations binding.');
		}

		await work(app.outboxOperations);
	} catch (error) {
		errors.push(error);
	}

	try {
		const stopped = await app.application.stop({ reason: 'Outbox command finished' });

		if (!stopped.successful) {
			throw new Error('Outbox application shutdown did not complete cleanly.');
		}
	} catch (error) {
		errors.push(error);
	}

	if (errors.length === 1) {
		throw errors[0];
	}

	if (errors.length > 1) {
		throw new AggregateError(errors, 'Outbox command and shutdown failed.');
	}
}

function createOutboxFailedCommands(boot: OutboxFailedBoot): {
	outboxFailedCommand: StrataCommand;
	outboxRetryCommand: StrataCommand;
	outboxForgetCommand: StrataCommand;
	outboxPruneCommand: StrataCommand;
} {
	return {
		async outboxFailedCommand(...args) {
			const [raw] = args;

			const limit = raw === undefined ? undefined : Number(raw);

			if (
				args.length > 1 ||
				(limit !== undefined &&
					(!/^[1-9]\d*$/.test(args[0] ?? '') || limit > MAX_FAILED_OUTBOX_DELIVERIES))
			) {
				throw new Error(
					`outbox:failed takes at most one limit, a whole number from 1 to ${MAX_FAILED_OUTBOX_DELIVERIES}.`,
				);
			}

			await withOutboxApplication(boot, async (operations) => {
				const deliveries = await operations.listFailed(limit);

				const waiting = await operations.listUnregistered();

				if (!deliveries.length) {
					console.log('No failed outbox deliveries.');
				}

				for (const { eventId, listenerName, attempts, maxAttempts, errorCode } of deliveries) {
					console.log(
						`${eventId} ${listenerName} (${attempts}/${maxAttempts} attempts) ${errorCode ?? 'unknown'}`,
					);
				}

				if (waiting.length) {
					console.log(
						'Waiting for a listener that is not registered. Register it, or use outbox:forget:',
					);
				}

				for (const { listenerName, event, count, oldestAgeMs } of waiting) {
					console.log(`${listenerName} for ${event}: ${count}, oldest ${age(oldestAgeMs)}`);
				}
			});
		},

		async outboxRetryCommand(...args) {
			const [eventId, listenerName] = args;

			if (args.length !== 2 || !isEventId(eventId) || !isListenerName(listenerName)) {
				throw new Error(
					`outbox:retry takes one event id and one listener name, ${IDENTIFIER_LETTERS}.`,
				);
			}

			await withOutboxApplication(boot, async (operations) => {
				if (!(await operations.retry(eventId, listenerName))) {
					throw new Error('Failed outbox delivery not found.');
				}

				console.log(`Requeued ${eventId} for ${listenerName}.`);
			});
		},

		async outboxForgetCommand(...args) {
			const {
				values: { listener },
				positionals,
			} = parseArgs({ args, allowPositionals: true, options: { listener: { type: 'string' } } });

			const ofListener = listener !== undefined;

			const [eventId, listenerName] = ofListener ? [undefined, listener] : positionals;

			if (
				positionals.length !== (ofListener ? 0 : 2) ||
				!isListenerName(listenerName) ||
				!(ofListener || isEventId(eventId))
			) {
				throw new Error(
					`outbox:forget takes one event id and one listener name, or --listener and a name, ${IDENTIFIER_LETTERS}.`,
				);
			}

			await withOutboxApplication(boot, async (operations) => {
				const { forgotten, running, registered } = await operations.forget(listenerName, eventId);

				const kept = [
					...(running ? [`A worker is running ${running}.`] : []),
					...(registered
						? [`${registered} may still be delivered: "${listenerName}" is registered.`]
						: []),
				];

				if (forgotten === 0) {
					throw new Error(
						['No outbox delivery was deleted.', ...(kept.length ? kept : ['None is left.'])].join(
							' ',
						),
					);
				}

				console.log(
					[`Deleted ${forgotten} outbox delivery(s) for ${listenerName}.`, ...kept].join(' '),
				);
			});
		},

		async outboxPruneCommand(...args) {
			if (args.length > 2 || args.some((arg) => !/^[1-9]\d*$/.test(arg))) {
				throw new Error(
					'outbox:prune takes retention days and a limit, both positive whole numbers.',
				);
			}

			const [retentionDays, limit] = args.map(Number);

			await withOutboxApplication(boot, async (operations) => {
				const count = await operations.pruneCompleted(retentionDays, limit);

				console.log(`Pruned ${count} completed outbox event(s).`);
			});
		},
	};
}

export type { OutboxCommandApplication };
export { createOutboxFailedCommands };
