import type { OutboxCommandOperations } from '#bootstrap/application';
import type { Application } from '#core/contracts/application';
import { MAX_FAILED_OUTBOX_DELIVERIES } from '#core/events/outbox/index';

import { bootCommand } from './projectCommands.ts';
import { textTable } from './textTable.ts';
import type { CommandInput, StrataAppConfig } from './types.ts';
import { withApplication } from './withApplication.ts';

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
	await withApplication(boot, async ({ outboxOperations }) => {
		if (!outboxOperations) {
			throw new Error('Outbox commands require an application-owned outbox operations binding.');
		}

		await work(outboxOperations);
	});
}

async function outboxFailedCommand(
	boot: OutboxFailedBoot,
	raw?: string,
	{ json = false } = {},
): Promise<void> {
	const limit = raw === undefined ? undefined : Number(raw);

	if (
		limit !== undefined &&
		(!/^[1-9]\d*$/.test(raw ?? '') || limit > MAX_FAILED_OUTBOX_DELIVERIES)
	) {
		throw new Error(
			`outbox:failed takes at most one limit, a whole number from 1 to ${MAX_FAILED_OUTBOX_DELIVERIES}.`,
		);
	}

	await withOutboxApplication(boot, async (operations) => {
		const deliveries = await operations.listFailed(limit);

		const waiting = await operations.listUnregistered();

		if (json) {
			const failed = deliveries.map(
				({ eventId, listenerName, attempts, maxAttempts, errorCode }) => ({
					eventId,
					listenerName,
					attempts,
					maxAttempts,
					errorCode: errorCode ?? 'unknown',
				}),
			);

			console.log(JSON.stringify({ failed, waiting }, null, 2));

			return;
		}

		console.log(
			deliveries.length
				? textTable(
						['event', 'listener', 'attempts', 'error'],
						deliveries.map((row) => [
							row.eventId,
							row.listenerName,
							`${row.attempts}/${row.maxAttempts}`,
							row.errorCode ?? 'unknown',
						]),
					)
				: 'No failed outbox deliveries.',
		);

		if (waiting.length) {
			console.log(
				'Waiting for a listener that is not registered. Register it, or use outbox:forget:',
			);
			console.log(
				textTable(
					['listener', 'event', 'deliveries', 'oldest'],
					waiting.map((row) => [
						row.listenerName,
						row.event,
						String(row.count),
						age(row.oldestAgeMs),
					]),
				),
			);
		}
	});
}

async function outboxRetryCommand(
	boot: OutboxFailedBoot,
	eventId: string | undefined,
	listenerName: string | undefined,
): Promise<void> {
	if (!isEventId(eventId) || !isListenerName(listenerName)) {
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
}

async function outboxForgetCommand(
	boot: OutboxFailedBoot,
	given: { readonly eventId?: string; readonly listenerName?: string; readonly listener?: string },
): Promise<void> {
	const { listener } = given;

	const ofListener = listener !== undefined;

	const listenerName = ofListener ? listener : given.listenerName;

	const eventId = ofListener ? undefined : given.eventId;

	// With --listener the line names no delivery; without it, one event and one listener.
	if (
		(ofListener && (given.eventId !== undefined || given.listenerName !== undefined)) ||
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
				['No outbox delivery was deleted.', ...(kept.length ? kept : ['None is left.'])].join(' '),
			);
		}

		console.log(
			[`Deleted ${forgotten} outbox delivery(s) for ${listenerName}.`, ...kept].join(' '),
		);
	});
}

const failed = (app: StrataAppConfig, { args, options, environment }: CommandInput) =>
	outboxFailedCommand(() => bootCommand(app, environment), args.limit, {
		json: options.json === true,
	});

const retry = (app: StrataAppConfig, { args, environment }: CommandInput) =>
	outboxRetryCommand(() => bootCommand(app, environment), args['event-id'], args.listener);

const forget = (app: StrataAppConfig, { args, options, environment }: CommandInput) =>
	outboxForgetCommand(() => bootCommand(app, environment), {
		eventId: args['event-id'],
		listenerName: args.listener,
		listener: options.listener === undefined ? undefined : String(options.listener),
	});

export type { OutboxCommandApplication };
export { failed, forget, retry };
