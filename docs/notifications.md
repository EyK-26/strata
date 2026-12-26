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

```ts
// src/commands/NotifyShipped.ts
import type { NamedCommand } from '@getstrata/framework/application';
import { createNotificationDispatcher } from '@getstrata/framework/mail';

import { OrderShippedNotification } from '../notifications/OrderShippedNotification.ts';

export default {
	name: 'notify:shipped',
	description: 'Tell a customer',
	async run({ services }) {
		const notifications = createNotificationDispatcher(services.mail);
		await notifications.send(
			{ getNotificationKey: () => 1, routeNotificationFor: () => 'customer@example.com' },
			new OrderShippedNotification('Shipped', 'Your order is on its way.'),
		);
	},
} satisfies NamedCommand;
```

With `MAIL_DRIVER=log` the mail appears in the log.

## Parts

| Part                            | Meaning                                                              |
| ------------------------------- | -------------------------------------------------------------------- |
| `via()`                         | Channel names, used in this order.                                   |
| `toMail()`                      | `{ subject, body?, markdown?, html? }`, or `null` to skip.           |
| `toDatabase()`                  | `{ type, title, body, data? }`, for the `database` channel.          |
| `routeNotificationFor(channel)` | The address for a channel, or `null` to skip mail.                   |
| `getNotificationKey()`          | The recipient's id. The `database` channel needs a positive integer. |

The second argument of `createNotificationDispatcher` is a store for `database`, an object with `create(input)` that you write. The third adds your own channels:

```ts fragment
const notifications = createNotificationDispatcher(services.mail, store, {
	sms: { send: async (recipient, notification) => sendSms(recipient, notification) },
});
```

`send` delivers at once. If a channel fails, it throws and skips the later channels; earlier ones are already sent. To send from a worker, call `send` inside a [job](jobs.md) and pass ids, not objects. A job may repeat, so give each channel its own job if duplicates matter.

## What goes wrong

| Message                                                      | Fix                                  |
| ------------------------------------------------------------ | ------------------------------------ |
| `Notification subclasses must implement via().`              | Return the channel names.            |
| `Notification channel "database" requires a database store.` | Pass a store as the second argument. |
| `Unsupported notification channel: "sms".`                   | Register it in the third argument.   |
