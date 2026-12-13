import { copyApplicationConfig, type DeepReadonly } from '../config/configSnapshot';
import { Job, type JobContext, type QueueDispatcher } from '../queue';
import { JobRegistry } from '../queue/jobRegistry';
import { type QueueRetryPolicy, snapshotQueueRetryPolicy } from '../queue/queueConfig';

import type { NotificationDispatcher } from './dispatcher';
import type { Notification } from './notification';
import type { Notifiable, NotificationChannelName } from './types';

interface NotificationDeliveryTarget {
	readonly dispatcher: NotificationDispatcher;
	readonly notifiable: Notifiable;
	readonly notification: Notification;
}

interface NotificationDelivery<TPayload extends object> {
	/** Application-owned job factory; also accepted by discoverJobs' explicit manifest. */
	readonly job: Readonly<{ name: string; create: () => Job }>;
	readonly enqueue: (
		queue: QueueDispatcher,
		channels: readonly NotificationChannelName[],
		payload: TPayload,
	) => Promise<void>;
}

class NotificationEnqueueError extends Error {
	readonly acceptedChannels: readonly NotificationChannelName[];
	readonly failedChannel: NotificationChannelName;

	constructor(
		accepted: readonly NotificationChannelName[],
		failedChannel: NotificationChannelName,
		cause: unknown,
	) {
		super('Notification channel enqueue failed; earlier channels may already be accepted.', {
			cause,
		});
		this.name = 'NotificationEnqueueError';
		this.acceptedChannels = Object.freeze([...accepted]);
		this.failedChannel = failedChannel;
	}
}

function snapshotPayload<TPayload extends object>(payload: TPayload): DeepReadonly<TPayload> {
	if (!payload || typeof payload !== 'object') {
		throw new TypeError('Notification delivery requires a plain-data payload.');
	}

	// The plain-data copy preserves the declared shape while freezing nested producer data.
	return copyApplicationConfig(payload);
}

/** Own one channel-job factory without serializing classes or scoped services. */
function createNotificationDelivery<TPayload extends object>(options: {
	readonly name: string;
	readonly registry: JobRegistry;
	readonly resolve: (
		payload: DeepReadonly<TPayload>,
		context: JobContext,
	) => NotificationDeliveryTarget | Promise<NotificationDeliveryTarget>;
	readonly retryPolicy?: QueueRetryPolicy;
}): NotificationDelivery<TPayload> {
	const { name, registry, resolve: resolver, retryPolicy } = options;

	if (
		typeof name !== 'string' ||
		!name.trim() ||
		name.length > 256 ||
		!(registry instanceof JobRegistry) ||
		typeof resolver !== 'function'
	) {
		throw new TypeError(
			'Notification delivery requires a name, application registry and resolver.',
		);
	}

	if (registry.has(name)) {
		throw new TypeError('Notification delivery job name is already registered.');
	}

	const resolve = resolver.bind(options);

	const retry = retryPolicy === undefined ? undefined : snapshotQueueRetryPolicy(retryPolicy);

	type Payload = { channel: NotificationChannelName; data: DeepReadonly<TPayload> };

	class ChannelJob extends Job<Payload> {
		declare readonly maxAttempts?: number;
		declare readonly backoffMs?: number;

		constructor() {
			super();

			if (retry) {
				this.maxAttempts = retry.maxAttempts;
				this.backoffMs = retry.backoffMs;
			}
		}

		override async handle(payload: Payload, context?: JobContext): Promise<void> {
			if (!context) {
				throw new TypeError('Queued notifications require an application job context.');
			}

			if (
				!payload ||
				typeof payload !== 'object' ||
				Array.isArray(payload) ||
				Object.keys(payload).sort().join(',') !== 'channel,data' ||
				typeof payload.channel !== 'string' ||
				!payload.channel ||
				!payload.data ||
				typeof payload.data !== 'object'
			) {
				throw new TypeError('Invalid notification channel job payload.');
			}

			context.signal.throwIfAborted();
			const target = await resolve(payload.data, context);

			context.signal.throwIfAborted();
			await target.dispatcher.sendChannel(payload.channel, target.notifiable, target.notification);
		}
	}

	const job = Object.freeze({ name, create: () => new ChannelJob() });

	registry.register(name, job.create);
	const producer = registry.track(name, new ChannelJob());

	return Object.freeze<NotificationDelivery<TPayload>>({
		job,
		async enqueue(queue, requested, payload) {
			const data = snapshotPayload(payload);

			if (!Array.isArray(requested)) {
				throw new TypeError('Invalid notification channel selection.');
			}

			const channels = [...new Set<NotificationChannelName>(requested)];

			if (channels.some((channel) => typeof channel !== 'string' || !channel)) {
				throw new TypeError('Invalid notification channel selection.');
			}

			const accepted: NotificationChannelName[] = [];

			for (const channel of channels) {
				try {
					await queue.dispatch(producer, { channel, data });
				} catch (error) {
					throw new NotificationEnqueueError(accepted, channel, error);
				}

				accepted.push(channel);
			}
		},
	});
}

export type { NotificationDelivery, NotificationDeliveryTarget };
export { createNotificationDelivery, NotificationEnqueueError };
