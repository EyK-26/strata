import { MAIL_TOKEN } from '#core/contracts/serviceTokens';
import type { MailSender } from '#core/mail/mailer';
import { sendMarkdownMail } from '#core/mail/markdownMailable';
import {
	type NotificationChannel,
	type NotificationChannels,
	NotificationDispatcher,
} from '#core/notifications/index';

/** Compiled by check; intentionally not executed. */
import { ServiceContainer } from '../../src/core/contracts/container';

export function notificationChannelContracts(): void {
	const sender: MailSender = {
		async send(message) {
			void message.subject;
		},
	};

	const container = new ServiceContainer();

	container.set(MAIL_TOKEN, sender);
	const resolved: MailSender = container.resolve(MAIL_TOKEN);

	const sms: NotificationChannel = {
		async send(recipient, notification) {
			if ('routeNotificationFor' in recipient) {
				recipient.routeNotificationFor('sms');
			}

			notification.via(recipient);
		},
	};

	const channels: NotificationChannels = { sms };

	new NotificationDispatcher(resolved, null, channels);
	void sendMarkdownMail(sender, { to: 'user@example.test', subject: 'Hello', markdown: 'Hi' });
	// @ts-expect-error A channel must expose the asynchronous delivery capability.
	const invalid: NotificationChannel = { send: () => 'delivered' };

	void invalid;
	// @ts-expect-error A mail service must implement the mail sending capability.
	container.set(MAIL_TOKEN, {});
}
