/** Compiled by check; intentionally not executed. */
import type { JobManifestEntry } from '@getstrata/bootstrap/discoverJobs';
import { ServiceContainer } from '@getstrata/core/contracts/container';
import { CORE_MAIL_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import type { MailSender } from '@getstrata/core/mail/mailer';
import { sendMarkdownMail } from '@getstrata/core/mail/markdownMailable';
import {
	createNotificationDelivery,
	createNotificationDispatcher,
	type Notifiable,
	type Notification,
	type NotificationChannel,
	type NotificationChannels,
} from '@getstrata/core/notifications';
import type { QueueDispatcher } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';

export function notificationChannelContracts(): void {
	const sender: MailSender = {
		async send(message) {
			void message.subject;
		},
	};

	const container = new ServiceContainer();

	container.set(CORE_MAIL_TOKEN, sender);
	const resolved: MailSender = container.resolve(CORE_MAIL_TOKEN);

	const sms: NotificationChannel = {
		async send(recipient, notification) {
			recipient.routeNotificationFor('sms');
			notification.via(recipient);
		},
	};

	const channels: NotificationChannels = { sms };

	createNotificationDispatcher(resolved, undefined, channels);
	void sendMarkdownMail(sender, { to: 'user@example.test', subject: 'Hello', markdown: 'Hi' });
	// @ts-expect-error A channel must expose the asynchronous delivery capability.
	const invalid: NotificationChannel = { send: () => 'delivered' };

	void invalid;
	// @ts-expect-error A mail service must implement the mail sending capability.
	container.set(CORE_MAIL_TOKEN, {});
}

export async function notificationDeliveryContracts(
	queue: QueueDispatcher,
	recipient: Notifiable,
	notification: Notification,
): Promise<void> {
	const dispatcher = createNotificationDispatcher({ async send() {} });

	const delivery = createNotificationDelivery<{ userId: number }>({
		name: 'notification.contract',
		registry: new JobRegistry(),
		resolve(payload, context) {
			const userId: number = payload.userId;

			const signal: AbortSignal = context.signal;

			void [userId, signal];

			return { dispatcher, notifiable: recipient, notification };
		},
	});

	const manifest: JobManifestEntry = delivery.job;

	await dispatcher.queue(recipient, notification, { queue, delivery, payload: { userId: 7 } });
	// @ts-expect-error The registered delivery payload requires its numeric identifier.
	await dispatcher.queue(recipient, notification, { queue, delivery, payload: { userId: '7' } });
	// @ts-expect-error Missing delivery payload fields cannot be inferred away.
	await dispatcher.queue(recipient, notification, { queue, delivery, payload: {} });
	// @ts-expect-error A resolver must return all live delivery capabilities.
	createNotificationDelivery({ name: 'invalid', registry: new JobRegistry(), resolve: () => ({}) });
	void manifest;
}
