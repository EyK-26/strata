import { validateEnv } from '@getstrata/core/config/envSchema';
import { queueEnvSchema, resolveQueueRuntimeConfig } from '@getstrata/core/queue/queueConfig';
import {
	createRedisQueueQuarantine,
	type QuarantinedQueueMessage,
	type QueueQuarantine,
} from '@getstrata/core/queue/queueQuarantine';

import { type QueueFailedBoot, withQueueApplication } from './queueFailed.ts';
import type { StrataCommand } from './types.ts';

type QueueQuarantineOpener = () => QueueQuarantine;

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

/** Opens the quarantine of a snapshot of the given environment on each call. */
function environmentQuarantineOpener(
	environment: Readonly<Record<string, string | undefined>>,
): QueueQuarantineOpener {
	const snapshot = Object.freeze({ ...environment });

	return () => openEnvironmentQuarantine(snapshot);
}

async function withQuarantine<T>(
	open: QueueQuarantineOpener,
	work: (quarantine: QueueQuarantine) => Promise<T>,
): Promise<T> {
	const quarantine = open();

	try {
		return await work(quarantine);
	} finally {
		quarantine.close();
	}
}

const PREVIEW_LENGTH = 80;

function describe(message: QuarantinedQueueMessage): string {
	const reason = message.reason ?? 'reason unknown';

	const at = message.quarantinedAt?.toISOString() ?? 'time unknown';

	const preview = JSON.stringify(message.payload.slice(0, PREVIEW_LENGTH));

	const more = message.payload.length > PREVIEW_LENGTH ? ` (${message.payload.length} chars)` : '';

	return `${message.id} ${reason} at ${at}: ${preview}${more}`;
}

async function queueQuarantinedCommand(
	open: QueueQuarantineOpener,
	limit: string | undefined,
): Promise<void> {
	const perPriority = limit === undefined ? undefined : Number(limit);

	await withQuarantine(open, async (quarantine) => {
		const messages = await quarantine.list(perPriority);

		if (!messages.length) {
			console.log('No quarantined messages.');
		}

		for (const message of messages) {
			console.log(describe(message));
		}
	});
}

async function queueForgetQuarantinedCommand(
	open: QueueQuarantineOpener,
	id: string | undefined,
): Promise<void> {
	if (!id) {
		throw new Error('queue:forget-quarantined requires a quarantined message id.');
	}

	await withQuarantine(open, async (quarantine) => {
		if (!(await quarantine.forget(id))) {
			throw new Error(`Quarantined message ${id} not found.`);
		}

		console.log(`Deleted quarantined message ${id}.`);
	});
}

async function queueFlushQuarantinedCommand(
	open: QueueQuarantineOpener,
	...args: string[]
): Promise<void> {
	if (args.length !== 1 || args[0] !== '--force') {
		throw new Error(
			'queue:flush-quarantined requires exactly one --force option to confirm deletion.',
		);
	}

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
	boot: QueueFailedBoot | undefined,
	...args: string[]
): Promise<void> {
	if (args.length !== 1 || args[0] !== '--force') {
		throw new Error(
			'queue:recover-quarantined requires exactly one --force option to confirm deletion.',
		);
	}

	if (!boot) {
		throw new Error('queue:recover-quarantined requires the application to record failed jobs.');
	}

	await withQueueApplication(boot, ({ queueServices }) =>
		withQuarantine(open, async (quarantine) => {
			const { recovered, retained } = await quarantine.recoverStorageUnavailable(queueServices);

			for (const { id, reason } of retained) {
				console.log(`Kept quarantined message ${id}: ${reason}.`);
			}

			console.log(`Recorded ${recovered} quarantined message(s) as failed jobs.`);
		}),
	);
}

/**
 * Quarantine can be reviewed and deleted; it is never replayed. Messages set aside because
 * failure storage was unavailable can be recorded as failed jobs once it is back.
 */
function createQueueQuarantineCommands(
	input: QueueQuarantineOpener | Readonly<Record<string, string | undefined>>,
	boot?: QueueFailedBoot,
): {
	queueQuarantinedCommand: StrataCommand;
	queueForgetQuarantinedCommand: StrataCommand;
	queueFlushQuarantinedCommand: StrataCommand;
	queueRecoverQuarantinedCommand: StrataCommand;
} {
	const open = typeof input === 'function' ? input : environmentQuarantineOpener(input);

	return {
		queueQuarantinedCommand: (limit?: string) => queueQuarantinedCommand(open, limit),
		queueForgetQuarantinedCommand: (id?: string) => queueForgetQuarantinedCommand(open, id),
		queueFlushQuarantinedCommand: (...args) => queueFlushQuarantinedCommand(open, ...args),
		queueRecoverQuarantinedCommand: (...args) =>
			queueRecoverQuarantinedCommand(open, boot, ...args),
	};
}

export type { QueueQuarantineOpener };
export { createQueueQuarantineCommands, environmentQuarantineOpener, openEnvironmentQuarantine };
