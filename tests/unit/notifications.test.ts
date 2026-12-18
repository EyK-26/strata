import { describe, expect, test } from 'bun:test';

import { LogMailDriver, Mailer } from '@getstrata/core/mail/mailer';
import {
	createNotificationDelivery,
	createNotificationDispatcher,
	type DatabaseNotificationStore,
	type Notifiable,
	Notification,
	type NotificationChannel,
	NotificationEnqueueError,
} from '@getstrata/core/notifications';
import type { QueueDispatcher } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';

const services = new JobRegistry().services;

class TestUser implements Notifiable {
	constructor(
		readonly id: number,
		readonly email: string,
	) {}

	getNotificationKey(): number {
		return this.id;
	}

	routeNotificationFor(channel: 'mail' | 'database'): string | number | null {
		if (channel === 'mail') {
			return this.email;
		}

		return this.id;
	}
}

class WelcomeNotification extends Notification<TestUser> {
	override via(): Array<'mail' | 'database'> {
		return ['mail', 'database'];
	}

	override toMail(): { subject: string; markdown: string } {
		return {
			subject: 'Welcome to GetStrata',
			markdown: 'Thanks for joining **GetStrata**!',
		};
	}

	override toDatabase(): {
		type: string;
		title: string;
		body: string;
		data: Record<string, unknown>;
	} {
		return {
			type: 'welcome',
			title: 'Welcome',
			body: 'Thanks for joining GetStrata!',
			data: { source: 'registration' },
		};
	}
}

class MailOnlyNotification extends Notification<TestUser> {
	override via(): Array<'mail'> {
		return ['mail'];
	}

	override toMail(): { subject: string; body: string } {
		return {
			subject: 'Ping',
			body: 'Plain text only',
		};
	}
}

class DefaultMethodsNotification extends Notification<TestUser> {
	override via(): Array<'mail'> {
		return ['mail'];
	}
}

class MissingViaNotification extends Notification<TestUser> {}

describe('Notification', () => {
	test('defaults toMail and toDatabase to null', () => {
		const notification = new DefaultMethodsNotification();

		expect(notification.toMail(new TestUser(1, 'user@example.test'))).toBeNull();
		expect(notification.toDatabase(new TestUser(1, 'user@example.test'))).toBeNull();
	});

	test('requires subclasses to implement via()', () => {
		expect(() => new MissingViaNotification().via(new TestUser(1, 'user@example.test'))).toThrow(
			'Notification subclasses must implement via().',
		);
	});
});

describe('NotificationDispatcher', () => {
	test('sends mail and database notifications', async () => {
		const mailMessages: string[] = [];

		const originalLog = console.log;

		console.log = (value?: unknown) => {
			mailMessages.push(String(value));
		};

		const databaseRecords: Array<Record<string, unknown>> = [];

		const store: DatabaseNotificationStore = {
			create(input) {
				databaseRecords.push(input as unknown as Record<string, unknown>);

				return Promise.resolve(input as unknown as Record<string, unknown>);
			},
		};

		const dispatcher = createNotificationDispatcher(new Mailer(new LogMailDriver()), store);

		try {
			await dispatcher.send(new TestUser(1, 'user@example.test'), new WelcomeNotification());
		} finally {
			console.log = originalLog;
		}

		expect(mailMessages.some((line) => line.includes('user@example.test'))).toBe(true);
		expect(mailMessages.some((line) => line.includes('Welcome to GetStrata'))).toBe(true);
		expect(databaseRecords).toEqual([
			{
				userId: 1,
				type: 'welcome',
				title: 'Welcome',
				body: 'Thanks for joining GetStrata!',
				data: { source: 'registration' },
			},
		]);
	});

	test('rejects database channel when store is not configured', async () => {
		const dispatcher = createNotificationDispatcher(new Mailer(new LogMailDriver()));

		await expect(
			dispatcher.send(new TestUser(1, 'user@example.test'), new WelcomeNotification()),
		).rejects.toThrow('Notification channel "database" requires a database store.');
	});

	test('sends plain text mail when markdown is omitted', async () => {
		const sent: Array<{ to: string; subject: string; body: string }> = [];

		const dispatcher = createNotificationDispatcher(
			new Mailer(
				new (class {
					send(message: { to: string; subject: string; body: string }) {
						sent.push(message);

						return Promise.resolve();
					}
				})(),
			),
		);

		await dispatcher.send(new TestUser(1, 'user@example.test'), new MailOnlyNotification());

		expect(sent).toEqual([{ to: 'user@example.test', subject: 'Ping', body: 'Plain text only' }]);
	});

	test('skips mail when route is null', async () => {
		const sent: string[] = [];

		const user: Notifiable = {
			getNotificationKey: () => 1,
			routeNotificationFor: () => null,
		};

		const dispatcher = createNotificationDispatcher(
			new Mailer(
				new (class {
					send(message: { body: string }) {
						sent.push(message.body);

						return Promise.resolve();
					}
				})(),
			),
		);

		await dispatcher.send(user, new MailOnlyNotification());
		expect(sent).toEqual([]);
	});
});

test('channels with no message or payload have no delivery side effects', async () => {
	class EmptyNotification extends Notification<TestUser> {
		override via(): Array<'mail' | 'database'> {
			return ['mail', 'database'];
		}
	}

	const calls: string[] = [];

	const dispatcher = createNotificationDispatcher(
		new Mailer({
			async send() {
				calls.push('mail');
			},
		}),
		{
			async create(input) {
				calls.push('database');

				return { ...input };
			},
		},
	);

	await dispatcher.send(new TestUser(1, 'one@example.test'), new EmptyNotification());
	expect(calls).toEqual([]);
});

test('preserves explicit HTML in mail notifications with a minimal sender', async () => {
	const messages: unknown[] = [];

	class HtmlNotification extends MailOnlyNotification {
		override toMail() {
			return { subject: 'HTML', body: 'Hello', html: '<p>Hello</p>' };
		}
	}

	const dispatcher = createNotificationDispatcher({
		async send(message) {
			messages.push(message);
		},
	});

	await dispatcher.send(new TestUser(1, 'one@example.test'), new HtmlNotification());
	expect(messages).toEqual([
		{ to: 'one@example.test', subject: 'HTML', body: 'Hello', html: '<p>Hello</p>' },
	]);
});

class SmsNotification extends Notification {
	override via() {
		return ['sms', 'webhook'];
	}
	readonly text = 'Your order shipped';
}

test('delivers custom channels in order with typed handler context', async () => {
	const calls: string[] = [];

	const sms: NotificationChannel = {
		async send(recipient, notification) {
			if (!(notification instanceof SmsNotification)) {
				throw new TypeError('Expected SMS notification');
			}

			calls.push(`sms:${recipient.routeNotificationFor('sms')}:${notification.text}`);
		},
	};

	const dispatcher = createNotificationDispatcher({ async send() {} }, undefined, {
		sms,
		webhook: {
			async send(recipient) {
				calls.push(`webhook:${recipient.getNotificationKey()}`);
			},
		},
	});

	await dispatcher.send(new TestUser(7, 'seven@example.test'), new SmsNotification());
	expect(calls).toEqual(['sms:7:Your order shipped', 'webhook:7']);
});

test('channel maps and method registrations are snapshotted per application', async () => {
	const calls: string[] = [];

	const channels = {
		sms: {
			async send() {
				calls.push('first');
			},
		},
		webhook: { async send() {} },
	};

	const first = createNotificationDispatcher({ async send() {} }, undefined, channels);

	channels.sms.send = async () => {
		calls.push('second');
	};
	const second = createNotificationDispatcher({ async send() {} }, undefined, channels);

	await first.send(new TestUser(1, 'one@example.test'), new SmsNotification());
	await second.send(new TestUser(1, 'one@example.test'), new SmsNotification());
	expect(calls).toEqual(['first', 'second']);
	const unconfigured = createNotificationDispatcher({ async send() {} });

	await expect(
		unconfigured.send(new TestUser(1, 'one@example.test'), new SmsNotification()),
	).rejects.toThrow('Unsupported notification channel: "sms".');
});

test('unsupported and misconfigured channels fail before any delivery', async () => {
	let sends = 0;

	class UnknownNotification extends MailOnlyNotification {
		override via(): ['mail'] {
			return ['mail'];
		}
	}

	// Runtime input may contain untrusted channel names, including prototype properties.
	for (const name of ['missing', 'toString', '__proto__', 'database']) {
		const notification = new UnknownNotification();

		notification.via = () => ['mail', name] as unknown as ['mail'];
		const dispatcher = createNotificationDispatcher({
			async send() {
				sends++;
			},
		});

		await expect(
			dispatcher.send(new TestUser(1, 'one@example.test'), notification),
		).rejects.toThrow();
	}

	expect(sends).toBe(0);
	expect(() =>
		createNotificationDispatcher({ async send() {} }, undefined, {
			sms: {} as NotificationChannel,
		}),
	).toThrow('Invalid notification channel registration: "sms".');
});

test('channel delivery failures propagate and stop later channels', async () => {
	const failure = new Error('SMS unavailable');

	let laterCalls = 0;

	const dispatcher = createNotificationDispatcher({ async send() {} }, undefined, {
		sms: {
			async send() {
				throw failure;
			},
		},
		webhook: {
			async send() {
				laterCalls++;
			},
		},
	});

	await expect(
		dispatcher.send(new TestUser(1, 'one@example.test'), new SmsNotification()),
	).rejects.toBe(failure);
	expect(laterCalls).toBe(0);
});

test('validates built-in capabilities during construction', () => {
	expect(() => createNotificationDispatcher({} as never)).toThrow(
		'Notification channel "mail" requires a mail sender.',
	);
	expect(() => createNotificationDispatcher({ async send() {} }, {} as never)).toThrow(
		'Notification channel "database" requires a database store.',
	);
});

test('allows explicit replacement of built-in channels', async () => {
	const calls: string[] = [];

	const dispatcher = createNotificationDispatcher(
		{
			async send() {
				throw new Error('unexpected default mail');
			},
		},
		undefined,
		{
			mail: {
				async send() {
					calls.push('mail override');
				},
			},
			database: {
				async send() {
					calls.push('database override');
				},
			},
		},
	);

	await dispatcher.send(new TestUser(1, 'one@example.test'), new WelcomeNotification());
	expect(calls).toEqual(['mail override', 'database override']);
});

test('built-in database delivery rejects malformed and unsafe user IDs before calling the store', async () => {
	const stored: number[] = [];

	const dispatcher = createNotificationDispatcher(
		{ async send() {} },
		{
			async create(input) {
				stored.push(input.userId);

				return { ...input };
			},
		},
	);

	class DatabaseOnlyNotification extends WelcomeNotification {
		override via(): Array<'database'> {
			return ['database'];
		}
	}

	const notification = new DatabaseOnlyNotification();

	for (const key of [
		'a1b2-uuid',
		'',
		' ',
		'1.5',
		'1e3',
		'0x10',
		' 1',
		'+1',
		'-1',
		'0',
		'9007199254740993',
		0,
		-1,
		1.5,
		NaN,
		Infinity,
		Number.MAX_SAFE_INTEGER + 1,
	]) {
		const recipient: Notifiable = {
			getNotificationKey: () => key,
			routeNotificationFor: () => null,
		};

		await expect(dispatcher.send(recipient, notification)).rejects.toThrow(
			'Notification channel "database" requires a positive safe-integer user ID.',
		);
	}

	expect(stored).toEqual([]);
	for (const key of [1, '42', Number.MAX_SAFE_INTEGER, String(Number.MAX_SAFE_INTEGER)]) {
		await dispatcher.send(
			{ getNotificationKey: () => key, routeNotificationFor: () => null },
			notification,
		);
	}

	expect(stored).toEqual([1, 42, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]);
});

test('custom database handlers support application-specific identifiers', async () => {
	const keys: Array<string | number> = [];

	const dispatcher = createNotificationDispatcher({ async send() {} }, undefined, {
		database: {
			async send(recipient) {
				keys.push(recipient.getNotificationKey());
			},
		},
	});

	class DatabaseOnlyNotification extends Notification {
		override via() {
			return ['database'];
		}
	}

	await dispatcher.send(
		{ getNotificationKey: () => 'uuid-account', routeNotificationFor: () => null },
		new DatabaseOnlyNotification(),
	);
	expect(keys).toEqual(['uuid-account']);
});

test('queued fan-out snapshots payload and reports partial acceptance safely', async () => {
	const registry = new JobRegistry();

	const payload = { userId: 7, message: 'private-notification-payload' };

	const calls: object[] = [];

	const failure = new Error('private-notification-payload');

	const queue: QueueDispatcher = {
		async dispatch(_job, captured) {
			calls.push(captured);
			payload.message = 'changed-after-first-enqueue';

			if (calls.length === 2) {
				throw failure;
			}
		},
	};

	const dispatcher = createNotificationDispatcher({ async send() {} }, undefined, {
		database: { async send() {} },
		webhook: { async send() {} },
	});

	class ThreeChannels extends Notification {
		override via() {
			return ['mail', 'database', 'webhook'];
		}
	}

	const delivery = createNotificationDelivery<typeof payload>({
		name: 'notifications.partial',
		registry,
		resolve() {
			throw new Error('Enqueue must not resolve delivery services');
		},
	});

	const error: unknown = await dispatcher
		.queue(new TestUser(7, 'seven@example.test'), new ThreeChannels(), { queue, delivery, payload })
		.catch((caught: unknown) => caught);

	expect(error).toBeInstanceOf(NotificationEnqueueError);

	if (!(error instanceof NotificationEnqueueError)) {
		throw new Error('Missing partial enqueue result');
	}

	expect(error.acceptedChannels).toEqual(['mail']);
	expect(error.failedChannel).toBe('database');
	expect(error.cause).toBe(failure);
	expect(Object.isFrozen(error.acceptedChannels)).toBe(true);
	expect(Object.prototype.propertyIsEnumerable.call(error, 'cause')).toBe(false);
	expect(String(error)).not.toContain('private-notification-payload');
	expect(JSON.stringify(error)).not.toContain('private-notification-payload');
	expect(calls).toEqual([
		{ channel: 'mail', data: { userId: 7, message: 'private-notification-payload' } },
		{ channel: 'database', data: { userId: 7, message: 'private-notification-payload' } },
	]);
});

test('queued selection preflights every channel and plain payload before any enqueue', async () => {
	const registry = new JobRegistry();

	let calls = 0;

	const queue: QueueDispatcher = {
		async dispatch() {
			calls++;
		},
	};

	const delivery = createNotificationDelivery<{ userId: number }>({
		name: 'notifications.preflight',
		registry,
		resolve() {
			throw new Error('Producer must not resolve a delivery');
		},
	});

	const dispatcher = createNotificationDispatcher({ async send() {} });

	const user = new TestUser(1, 'one@example.test');

	await expect(
		dispatcher.queue(user, new WelcomeNotification(), {
			queue,
			delivery,
			payload: { userId: 1 },
		}),
	).rejects.toThrow('requires a database store');
	for (const payload of [new Date(), { userId: () => 1 }, null, 1]) {
		await expect(
			dispatcher.queue(user, new MailOnlyNotification(), {
				queue,
				delivery,
				payload: payload as never,
			}),
		).rejects.toThrow(TypeError);
	}

	expect(calls).toBe(0);
	const duplicate = new MailOnlyNotification();

	duplicate.via = () => ['mail', 'mail'];
	await dispatcher.queue(user, duplicate, { queue, delivery, payload: { userId: 1 } });
	expect(calls).toBe(1);
	duplicate.via = () => [];
	await dispatcher.queue(user, duplicate, { queue, delivery, payload: { userId: 1 } });
	expect(calls).toBe(1);
	for (const channels of [null, 'mail', [undefined]]) {
		await expect(delivery.enqueue(queue, channels as never, { userId: 1 })).rejects.toThrow(
			'Invalid notification channel selection',
		);
	}

	expect(calls).toBe(1);
});

test('notification factories snapshot retry settings and preflight registration', async () => {
	const registry = new JobRegistry();

	for (const options of [
		{
			name: 'x'.repeat(257),
			registry,
			resolve: () => {
				throw new Error('unused');
			},
		},
		{
			name: '',
			registry,
			resolve: () => {
				throw new Error('unused');
			},
		},
		{
			name: 'invalid',
			registry: {} as JobRegistry,
			resolve: () => {
				throw new Error('unused');
			},
		},
		{ name: 'invalid', registry, resolve: null as never },
		{
			name: 'invalid',
			registry,
			resolve: () => {
				throw new Error('unused');
			},
			retryPolicy: { maxAttempts: 0, backoffMs: 0 },
		},
	]) {
		expect(() => createNotificationDelivery(options)).toThrow(TypeError);
	}

	expect(registry.names()).toEqual([]);
	const retryPolicy = { maxAttempts: 2, backoffMs: 0 };

	const delivery = createNotificationDelivery<{ id: number }>({
		name: 'notifications.configuration',
		registry,
		retryPolicy,
		resolve() {
			throw new Error('unused');
		},
	});

	retryPolicy.maxAttempts = 9;
	expect(delivery.job.create().maxAttempts).toBe(2);
	expect(delivery.job.create().backoffMs).toBe(0);
	expect(Object.isFrozen(delivery)).toBe(true);
	expect(Object.isFrozen(delivery.job)).toBe(true);
	expect(() =>
		createNotificationDelivery({
			name: delivery.job.name,
			registry,
			resolve() {
				throw new Error('unused');
			},
		}),
	).toThrow('already registered');
	await expect(delivery.job.create().handle({})).rejects.toThrow('application job context');
});

test('queued jobs validate payloads and keep their selected channel', async () => {
	const dispatcher = createNotificationDispatcher({ async send() {} });

	const context = { jobId: 'notification-test', signal: new AbortController().signal, services };

	let resolves = 0;

	const notice = new MailOnlyNotification();

	notice.via = () => {
		throw new Error('Queued delivery must not recalculate via');
	};
	const delivery = createNotificationDelivery<{ id: number }>({
		name: 'notifications.validate',
		registry: new JobRegistry(),
		resolve() {
			resolves++;

			return { dispatcher, notifiable: new TestUser(1, 'one@example.test'), notification: notice };
		},
	});

	const job = delivery.job.create();

	for (const payload of [
		null,
		1,
		[],
		{},
		{ channel: '', data: {} },
		{ channel: 1, data: {} },
		{ channel: 'mail', data: 1 },
		{ channel: 'mail', data: null },
		{ channel: 'mail', data: {}, extra: true },
	]) {
		await expect(job.handle(payload as never, context)).rejects.toThrow(
			'Invalid notification channel job payload',
		);
	}

	expect(resolves).toBe(0);
	await expect(job.handle({ channel: 'mail', data: { id: 1 } }, context)).resolves.toBeUndefined();
	expect(resolves).toBe(1);
	await expect(job.handle({ channel: 'private-channel-value', data: {} }, context)).rejects.toThrow(
		'Queued notification channel is not configured.',
	);
	const controller = new AbortController();

	controller.abort(new Error('Delivery stopped'));
	await expect(
		job.handle(
			{ channel: 'mail', data: {} },
			{
				jobId: 'cancelled',
				signal: controller.signal,
				services,
			},
		),
	).rejects.toThrow('Delivery stopped');
	expect(resolves).toBe(2);
});

test('notification cancellation during resolution prevents channel effects', async () => {
	const controller = new AbortController();

	let sends = 0;

	const dispatcher = createNotificationDispatcher({
		async send() {
			sends++;
		},
	});

	const delivery = createNotificationDelivery<{ id: number }>({
		name: 'notification.cancelled',
		registry: new JobRegistry(),
		resolve() {
			controller.abort(new Error('Stopped during recipient lookup'));

			return {
				dispatcher,
				notifiable: new TestUser(1, 'one@example.test'),
				notification: new MailOnlyNotification(),
			};
		},
	});

	await expect(
		delivery.job.create().handle(
			{ channel: 'mail', data: { id: 1 } },
			{
				jobId: 'stopped',
				signal: controller.signal,
				services,
			},
		),
	).rejects.toThrow('Stopped during recipient lookup');
	await expect(
		dispatcher.sendChannel(
			1 as never,
			new TestUser(1, 'one@example.test'),
			new MailOnlyNotification(),
		),
	).rejects.toThrow('Queued notification channel is not configured');
	expect(sends).toBe(0);
});
