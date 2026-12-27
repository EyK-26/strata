# Mail

Send mail with `services.mail`. Account mail (verification, password reset) uses the same sender.

```ts
// src/mail/ReceiptMail.ts
import { buildMarkdownMailMessage } from '@getstrata/framework/mail';

export function ReceiptMail(to: string, appName: string) {
	return buildMarkdownMailMessage({
		to,
		subject: `Your receipt from ${appName}`,
		markdown: 'Thank you for your order.\n\n[See your orders](https://shop.example.com/orders)',
		layout: { footer: `Sent by ${appName}` },
	});
}
```

```ts
// src/http/controllers/ReceiptMailController.ts
import type { ModuleServices } from '@getstrata/framework/application';

import { ReceiptMail } from '../../mail/ReceiptMail.ts';

export class ReceiptMailController {
	private readonly mail;

	constructor(services: ModuleServices) {
		this.mail = services.mail;
	}

	async send() {
		await this.mail.send(ReceiptMail('ada@example.com', 'Shop'));
		return { sent: true };
	}
}
```

HTML written in `markdown` is shown as text. Write links as `[text](https://...)`; web and mail
addresses are the only links kept, and images are left out.

A message is `{ to, subject, body, html?, signal? }`. `bun strata make:mail Receipt` writes a
builder. Send slow or retryable mail from a [job](jobs.md). For several channels, see
[notifications](notifications.md).

Password reset and registration mail is sent after the response, 8 at a time. Each process keeps up
to `ACCOUNT_MAIL_MAX_PENDING` (256) waiting or being sent and drops more, with a warning and the
`strata_account_mail_dropped_total` metric.

## Drivers

`MAIL_DRIVER` is `log` (default) or `smtp`. The log driver prints the message with links redacted. With `APP_ENV=local` or `development`, account mail (verification, password reset, invitation) is printed in full, so you can follow its link.

| Setting                          | Meaning                                                              |
| -------------------------------- | -------------------------------------------------------------------- |
| `MAIL_HOST`, `MAIL_FROM`         | Required with `smtp`.                                                |
| `MAIL_PORT`                      | 587 by default.                                                      |
| `MAIL_USERNAME`, `MAIL_PASSWORD` | Both, or neither.                                                    |
| `MAIL_SECURE`                    | `true` for TLS from the start (port 465). `false` requires STARTTLS. |
| `MAIL_TIMEOUT_MS`                | Whole-send deadline, 10000.                                          |
| `MAIL_ALLOW_INSECURE_LOCAL`      | Plain SMTP to `localhost`, no password; refused in production.       |

TLS certificates are always checked; there is no unencrypted fallback. A boot with `smtp` and a
missing host or sender fails.

## Local mail

Run Mailpit and set:

```sh
MAIL_DRIVER=smtp
MAIL_HOST=127.0.0.1
MAIL_PORT=1025
MAIL_FROM=noreply@example.test
MAIL_SECURE=false
MAIL_ALLOW_INSECURE_LOCAL=true
```

`bunx create-strata my-app --mail smtp --docker` writes a Compose file with Mailpit.

## Another provider

Pass your own driver to `defineApplication`. It has one method, `send(message)`:

```ts
// src/mail/HttpMailDriver.ts
import type { MailDriver, MailMessage } from '@getstrata/framework/mail';

export class HttpMailDriver implements MailDriver {
	constructor(private readonly apiKey: string) {}

	async send(message: MailMessage) {
		const response = await fetch('https://mail.example.com/send', {
			method: 'POST',
			headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
			body: JSON.stringify({ to: message.to, subject: message.subject, text: message.body }),
			signal: AbortSignal.any([
				AbortSignal.timeout(10_000),
				...(message.signal ? [message.signal] : []),
			]),
		});
		await response.body?.cancel();
		if (!response.ok) throw new Error(`Mail provider answered ${response.status}`);
	}
}
```

```ts
// src/app.ts
import { defineApplication } from '@getstrata/framework/application';

import { HttpMailDriver } from './mail/HttpMailDriver.ts';

export default defineApplication({
	name: 'shop',
	mail: (environment) => new HttpMailDriver(environment.MAIL_API_KEY ?? ''),
});
```

With your own driver, production needs no `MAIL_DRIVER`.

A send that fails after the provider accepted it may be sent twice when retried. Do not log
message bodies or keys.

## Test

`app.mail.assertSent((mail) => mail.to === 'ada@example.com')`, see [testing](testing.md#fakes).

## When something fails

| Message                                                   | What to do                                                                   |
| --------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `MAIL_DRIVER="smtp" requires MAIL_HOST to be set.`        | Set `MAIL_HOST` (and `MAIL_FROM`).                                           |
| STARTTLS or TLS errors                                    | Match the port to `MAIL_SECURE`.                                             |
| `MAIL_ALLOW_INSECURE_LOCAL is not allowed in production.` | Remove it and configure TLS.                                                 |
| No mail arrives locally                                   | With `log`, read the log. Only account mail shows its links, in development. |
