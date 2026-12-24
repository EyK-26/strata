import type { OutboxCommandOperations } from '@getstrata/bootstrap/application';
import type { Application } from '@getstrata/core/contracts/application';
import { MAX_FAILED_OUTBOX_DELIVERIES } from '@getstrata/core/events/outbox';

import type { StrataCommand } from './types';

interface OutboxCommandApplication {
	readonly application: Application;
	readonly outboxOperations?: OutboxCommandOperations;
}

type OutboxFailedBoot = () => OutboxCommandApplication | Promise<OutboxCommandApplication>;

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
	outboxReplayCommand: StrataCommand;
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

				if (!deliveries.length) {
					console.log('No failed outbox deliveries.');
				}

				for (const { eventId, listenerName, attempts, maxAttempts, errorCode } of deliveries) {
					console.log(
						`${eventId} ${listenerName} (${attempts}/${maxAttempts} attempts) ${errorCode ?? 'unknown'}`,
					);
				}
			});
		},

		async outboxReplayCommand(...args) {
			const [eventId, listenerName] = args;

			if (
				args.length !== 2 ||
				!eventId ||
				!listenerName ||
				!/^[-\w.:]{1,64}$/.test(eventId) ||
				!/^[-\w.:]{1,128}$/.test(listenerName)
			) {
				throw new Error(
					'outbox:replay takes one event id and one listener name, of letters, digits, "-", "_", "." and ":".',
				);
			}

			await withOutboxApplication(boot, async (operations) => {
				if (!(await operations.replay(eventId, listenerName))) {
					throw new Error('Failed outbox delivery not found.');
				}

				console.log(`Requeued ${eventId} for ${listenerName}.`);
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
