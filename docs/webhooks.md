# Webhooks and outbound requests

## Send webhooks

Customers register a URL; your app delivers events to it.

```sh
bun strata install webhooks
bun strata migrate
```

This adds `webhooks: true`. Subscriptions belong to a workspace (or to the application), and only
its owners and administrators with MFA manage them.

| Request                               | Does                                                            |
| ------------------------------------- | --------------------------------------------------------------- |
| `POST /api/v1/webhooks`               | Subscribe `{ "url", "events": "order.created" }` (`*` for all). |
| `GET /api/v1/webhooks?after=<id>`     | List, 100 per page.                                             |
| `DELETE /api/v1/webhooks/:id`         | Remove and erase the secret.                                    |
| `POST /api/v1/webhooks/:id/test`      | Queue a test delivery.                                          |
| `GET /api/v1/webhooks/:id/deliveries` | Recent attempts.                                                |

API tokens need `webhooks:read` or `webhooks:write` (plus `workspace:manage` with workspaces).
The answer to `POST` shows `signingSecret` once. Keys are encrypted with
`KMS_ENCRYPTION_KEYRING`.

Publish an event in the same transaction as your change:

```ts
// src/orders/publish.ts
import type { ModuleServices } from '@getstrata/framework/application';
import { DB } from '@getstrata/framework/database';

export function publishOrder({ outbox }: ModuleServices, id: number) {
	return DB.transaction((transaction) =>
		outbox.publish(transaction, 'webhook.publish', { event: 'order.created', data: { id } }),
	);
}
```

Run `bun run outbox:work` (and `bun strata queue:work` with Redis). Delivery is at least once, with
the same delivery id on every attempt. Failed ones show in `bun strata queue:failed` and retry with
`queue:retry`. Send only data the receiver may see. Delivery refuses private addresses and follows
no redirects; production needs HTTPS. Locally, set `WEBHOOK_ALLOW_PRIVATE=true`.

## Receive webhooks

Put the route in `src/routes/api.ts` (it gets `/api/v1`), exempt it from CSRF, and verify the signature over the raw body before you do anything:

```ts
// src/http/controllers/OrderHookController.ts
import type { ModuleServices } from '@getstrata/framework/application';
import { BadRequestError } from '@getstrata/framework/errors';
import { verifyWebhookSignature } from '@getstrata/framework/http';
import type { Context } from '@getstrata/framework/routes';
import { ENVIRONMENT_TOKEN } from '@getstrata/framework/services';

export class OrderHookController {
	private readonly secret: string;

	constructor(services: ModuleServices) {
		this.secret = services.resolve(ENVIRONMENT_TOKEN).HOOK_SECRET ?? '';
	}

	async store({ request }: Context) {
		const body = await request.text();
		try {
			verifyWebhookSignature(body, request.headers.get('x-signature'), this.secret);
		} catch {
			throw new BadRequestError('Bad signature.');
		}
		return { received: true };
	}
}
```

```ts
// src/routes/api.ts
import { defineRoutes, post } from '@getstrata/framework/routes';

import { OrderHookController } from '../http/controllers/OrderHookController.ts';

export default defineRoutes({
	orderHook: post('/hooks/orders', [OrderHookController, 'store'], { csrf: 'exempt' }),
});
```

The header looks like `t=<unix seconds>,id=<delivery id>,v1=<hex HMAC-SHA256 of "t.id.body">`.
Deliveries from a Strata app use `x-<APP_KEY_PREFIX>-signature` (`WEBHOOK_SIGNATURE_HEADER`).
Store the id and skip repeats.

A test signs a delivery the same way. `webhookSignatureHeaderValue` gives the whole header, and
`signWebhookPayload` its `v1` part for a provider with a header of its own:

```ts
// tests/feature/OrderHook.test.ts
import { test } from 'bun:test';

import { useApplication, webhookSignatureHeaderValue } from '@getstrata/framework/testing';

const app = useApplication({ environment: { HOOK_SECRET: 'test-secret' } });

test('takes a signed delivery', async () => {
	const body = JSON.stringify({ order: 1 });
	const signature = webhookSignatureHeaderValue({
		secret: 'test-secret',
		body,
		id: 'delivery-1',
		timestamp: Math.floor(Date.now() / 1000),
	});
	const headers = { 'x-signature': signature, 'content-type': 'application/json' };

	(await app.post('/api/v1/hooks/orders', body, { headers })).assertOk();
});
```

## Call other services

```ts
import { httpClient, safeFetch } from '@getstrata/framework/http';

export async function rates() {
	const api = httpClient('https://api.example.com')
		.withHeaders({ accept: 'application/json' })
		.retry(2);
	const response = await api.get('/rates');
	return response.json();
}

export async function fetchUserUrl(url: string) {
	const response = await safeFetch(url, {}, { timeoutMs: 5_000 });
	return response.text();
}
```

Use `safeFetch` for any address a user supplied. It refuses private, loopback and other
non-public addresses, pins the address it checked, follows no redirects unless
`maxRedirects` is set, and allows HTTPS only in production. `httpClient` keeps your credentials on
its own origin and retries only `GET`. Read or cancel every response body.

## When something fails

| Symptom                         | What to do                                        |
| ------------------------------- | ------------------------------------------------- |
| Deliveries stay pending         | Run `bun run outbox:work`.                        |
| Delivery to `localhost` refused | `WEBHOOK_ALLOW_PRIVATE=true`, outside production. |
| A signature never verifies      | Verify the raw text, and check the server clock.  |
| `403` on your webhook route     | Add `csrf: 'exempt'`.                             |
