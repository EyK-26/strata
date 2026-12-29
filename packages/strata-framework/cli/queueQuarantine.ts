import { validateEnv } from '#core/config/envSchema';
import { queueEnvSchema, resolveQueueRuntimeConfig } from '#core/queue/queueConfig';
import {
	createRedisQueueQuarantine,
	type QuarantinedQueueMessage,
	type QueueQuarantine,
} from '#core/queue/queueQuarantine';

import { loadApplication } from './loadApplication.ts';
import { bootCommand } from './projectCommands.ts';
import { displayError, type QueueFailedBoot } from './queueFailed.ts';
import { printListing } from './textTable.ts';
import type { CommandInput, StrataAppConfig } from './types.ts';
import { withApplication } from './withApplication.ts';

type QueueQuarantineOpener = () => QueueQuarantine | Promise<QueueQuarantine>;

/** The quarantine of the Redis Streams queue that REDIS_URL configures. */
function openEnvironmentQuarantine(
	environment: Readonly<Record<string, string | undefined>>,
): QueueQuarantine {
	validateEnv(queueEnvSchema, environment);

	const redisUrl = environment.REDIS_URL?.trim();

	if (!redisUrl) {
		throw new Error('Queue quarantine commands require REDIS_URL.');
	}

	let url: URL;

	try {
		url = new URL(redisUrl);
	} catch {
		throw new Error('Queue quarantine commands require a valid redis:// or rediss:// REDIS_URL.');
	}

	if (!['redis:', 'rediss:'].includes(url.protocol) || !url.hostname) {
		throw new Error('Queue quarantine commands require a valid redis:// or rediss:// REDIS_URL.');
	}

	return createRedisQueueQuarantine({
		redisUrl,
		keys: resolveQueueRuntimeConfig(environment).queueKeys,
	});
}

async function withQuarantine<T>(
	open: QueueQuarantineOpener,
	work: (quarantine: QueueQuarantine) => Promise<T>,
): Promise<T> {
	const quarantine = await open();

	try {
		return await work(quarantine);
	} finally {
		quarantine.close();
	}
}

const PREVIEW_LENGTH = 80;

function quarantineRow(message: QuarantinedQueueMessage) {
	return {
		id: message.id,
		reason: message.reason ?? 'reason unknown',
		quarantinedAt: message.quarantinedAt?.toISOString() ?? 'time unknown',
		preview: message.payload.slice(0, PREVIEW_LENGTH),
		length: message.payload.length,
	};
}

async function queueQuarantinedCommand(
	open: QueueQuarantineOpener,
	limit: string | undefined,
	{ json = false } = {},
): Promise<void> {
	const perPriority = limit === undefined ? undefined : Number(limit);

	await withQuarantine(open, async (quarantine) => {
		printListing((await quarantine.list(perPriority)).map(quarantineRow), {
			json,
			headers: ['id', 'reason', 'quarantined at', 'characters', 'preview'],
			cells: ({ id, reason, quarantinedAt, preview, length }) => [
				id,
				reason,
				quarantinedAt,
				String(length),
				JSON.stringify(preview),
			],
			empty: 'No quarantined messages.',
		});
	});
}

async function queueForgetQuarantinedCommand(
	open: QueueQuarantineOpener,
	id: string,
): Promise<void> {
	await withQuarantine(open, async (quarantine) => {
		if (!(await quarantine.forget(id))) {
			throw new Error(`Quarantined message ${id} not found.`);
		}

		console.log(`Deleted quarantined message ${id}.`);
	});
}

async function queueFlushQuarantinedCommand(open: QueueQuarantineOpener): Promise<void> {
	await withQuarantine(open, async (quarantine) => {
		console.log(`Deleted ${await quarantine.flush()} quarantined message(s).`);
	});
}

/**
 * Records storage-unavailable messages as failed jobs through the application, then deletes
 * them. The application boots first, so a configuration error deletes nothing.
 */
async function queueRecoverQuarantinedCommand(
	open: QueueQuarantineOpener,
	boot: QueueFailedBoot,
): Promise<void> {
	await withApplication(boot, ({ queueServices }) =>
		withQuarantine(open, async (quarantine) => {
			const { recovered, retained } = await quarantine.recoverStorageUnavailable(queueServices);

			for (const { id, reason, error } of retained) {
				const cause = error === undefined ? '' : ` (${displayError(error)})`;

				console.log(`Kept quarantined message ${id}: ${reason}${cause}.`);
			}

			console.log(`Recorded ${recovered} quarantined message(s) as failed jobs.`);

			const refused = retained.filter(({ error }) => error !== undefined);

			if (refused.length > 0) {
				throw new Error(
					`${refused.length} quarantined message(s) could not be recorded as failed jobs.`,
					{ cause: refused[0]?.error },
				);
			}
		}),
	);
}

/**
 * Quarantine can be reviewed and deleted; it is never replayed. Messages set aside because
 * failure storage was unavailable can be recorded as failed jobs once it is back.
 */
const quarantineOpener =
	(app: StrataAppConfig, { environment }: CommandInput): QueueQuarantineOpener =>
	async () =>
		openEnvironmentQuarantine((await loadApplication(app)).settings(environment));

const list = (app: StrataAppConfig, input: CommandInput) =>
	queueQuarantinedCommand(quarantineOpener(app, input), input.args.limit, {
		json: input.options.json === true,
	});

const forget = (app: StrataAppConfig, input: CommandInput) =>
	queueForgetQuarantinedCommand(quarantineOpener(app, input), input.args.id ?? '');

const flush = (app: StrataAppConfig, input: CommandInput) =>
	queueFlushQuarantinedCommand(quarantineOpener(app, input));

const recover = (app: StrataAppConfig, input: CommandInput) =>
	queueRecoverQuarantinedCommand(quarantineOpener(app, input), () =>
		bootCommand(app, input.environment),
	);

export {
	flush,
	forget,
	list,
	openEnvironmentQuarantine,
	quarantineOpener,
	queueRecoverQuarantinedCommand,
	recover,
};
