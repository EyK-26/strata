# Notifications

A notification is one message with one or more channels. Use it when the same event goes to mail and elsewhere. For a single email, use [mail](mail.md).

```sh
bun strata make:notification OrderShipped
```

```ts
// src/notifications/OrderShippedNotification.ts
import { Notification } from '@getstrata/framework/mail';

export class OrderShippedNotification extends Notification {
	constructor(
		readonly subject: string,
		readonly body: string,
	) {
		super();
	}

	override via() {
		return ['mail'];
	}

	override toMail() {
		return { subject: this.subject, body: this.body };
	}
}
```

Send it from a job, so that nothing goes out for work that rolls back:

```ts
// src/jobs/NotifyShippedJob.ts
import { defineJob } from '@getstrata/framework/queue';

import { User } from '../models/User.ts';
import { OrderShippedNotification } from '../notifications/OrderShippedNotification.ts';

export default defineJob({
	name: 'notify-shipped',
	async handle(payload: { userId: number }, _context, { notifications }) {
		await notifications.send(
			await User.findOrFail(payload.userId),
			new OrderShippedNotification('Shipped', 'Your order is on its way.'),
		);
	},
});
```

```ts fragment
await DB.transaction(async () => {
	await order.update({ shipped: true });
	await services.queue.dispatch(new NotifyShippedJob(), { userId: user.id });
});
```

`services.notifications.send` itself does not wait for a commit: it delivers when you call it. A job dispatched inside a transaction is published after the commit and dropped on rollback. Without a job, call `send` in `tx.afterCommit`.

A recipient is anyone with `id` and `email`, such as a user record or the signed-in user; a user without an address is refused with a `TypeError`. A recipient with its own addresses implements `getNotificationKey()` and `routeNotificationFor(channel)`. With `MAIL_DRIVER=log` the mail appears in the log.

## Parts

| Part                            | Meaning                                                     |
| ------------------------------- | ----------------------------------------------------------- |
| `via()`                         | Channel names, used in this order.                          |
| `toMail()`                      | `{ subject, body?, markdown?, html? }`, or `null` to skip.  |
| `toDatabase()`                  | `{ type, title, body, data? }`, for the `database` channel. |
| `routeNotificationFor(channel)` | Only for a recipient that routes itself. `null` skips.      |
| `getNotificationKey()`          | Only for a recipient that routes itself. Its id.            |

`defineApplication({ notifications: { database, channels: { sms } } })` sets up the other channels. `database` is a store with `create(input)` that you write, and needs a positive integer id. `channels` adds your own, each a `NotificationChannel` (from `@getstrata/framework/mail`) whose `send(recipient, notification)` gets the recipient as passed.

If a channel fails, `send` throws and skips the later channels; earlier ones are already sent. A job may repeat, so give each channel its own job if duplicates matter.

## What goes wrong

| Message                                                      | Fix                                 |
| ------------------------------------------------------------ | ----------------------------------- |
| `Notification subclasses must implement via().`              | Return the channel names.           |
| `Notification channel "database" requires a database store.` | Set `notifications.database`.       |
| `Unsupported notification channel: "sms".`                   | Add it to `notifications.channels`. |
