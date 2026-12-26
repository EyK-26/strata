import type { AuthUser } from '../auth/authContext';

import type { Notification } from './notification.ts';

/** Channel names belong to the application; built-ins retain editor completion. */
type NotificationChannelName = 'mail' | 'database' | (string & {});

/** An application-owned delivery capability. Failures propagate to the caller. */
interface NotificationChannel {
	send(notifiable: Notifiable, notification: Notification): Promise<void>;
}

type NotificationChannels = Readonly<Record<string, NotificationChannel>>;

interface MailNotificationMessage {
	subject: string;
	markdown?: string;
	body?: string;
	html?: string;
}

interface DatabaseNotificationPayload {
	type: string;
	title: string;
	body: string;
	data?: Record<string, unknown>;
	notifiableType?: string | null;
	notifiableId?: number | null;
}

interface DatabaseNotificationStore {
	create(input: DatabaseNotificationPayload & { userId: number }): Promise<Record<string, unknown>>;
}

/** A recipient that says itself where each channel reaches it. */
interface RoutedNotifiable {
	getNotificationKey(): string | number;
	routeNotificationFor(channel: NotificationChannelName): string | number | null;
}

/** Whoever has an id and an address, such as the signed-in user or a user record. */
type Notifiable =
	| RoutedNotifiable
	// An account without an address is refused when mail is sent to it.
	| AuthUser
	| Readonly<{ id: number | string; email: string }>
	| Readonly<{ id: number | string; get(key: 'email'): string }>;

/** Sends one notification over each channel its `via()` names. */
interface Notifications {
	send(recipient: Notifiable, notification: Notification): Promise<void>;
}

export type {
	DatabaseNotificationPayload,
	DatabaseNotificationStore,
	MailNotificationMessage,
	Notifiable,
	NotificationChannel,
	NotificationChannelName,
	NotificationChannels,
	Notifications,
	RoutedNotifiable,
};
