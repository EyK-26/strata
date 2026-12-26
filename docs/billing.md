# Billing

The framework keeps each workspace's Stripe subscription current. You map Stripe prices to what
your app gives.

```sh
bun strata install billing
bun strata migrate
```

This adds `billing: true` and a migration. A new app takes `--billing`.

```ts
// src/app.ts
import { defineApplication } from '@getstrata/framework/application';

import auth from './config/auth.ts';

// Your Stripe price ids and what each one gives.
const PLANS = new Map([['price_123', 'pro']]);

export default defineApplication({
	name: 'shop',
	auth,
	billing: {
		async onEvent(event, { database }) {
			// Runs once per new event, in the same transaction. A throw rolls all of it back.
			const subscription = event.data.object as {
				id: string;
				items?: { data: { price: { id: string } }[] };
			};
			const price = subscription.items?.data[0]?.price.id ?? '';
			await database.execute({
				// The time test skips an event that is older than the stored state.
				text: `UPDATE subscription SET plan = CASE WHEN status = 'canceled' THEN 'free' ELSE $1 END
					WHERE stripe_subscription_id = $2 AND stripe_event_time = to_timestamp($3)`,
				params: [PLANS.get(price) ?? 'free', subscription.id, event.created],
			});
		},
	},
});
```

## Set up Stripe

1. Set `STRIPE_WEBHOOK_SECRET`.
2. In Stripe, send `customer.subscription.created`, `updated` and `deleted` to
   `POST /billing/webhooks/stripe`.

The endpoint checks the signature on the raw body with a 5 minute tolerance. A bad signature is
`401`, a malformed subscription event `400`. Other events are acknowledged and ignored. A repeated
event answers `duplicate: true`. Older events never overwrite newer ones, and a canceled
subscription stays canceled.

## Read the subscription

`GET /api/v1/billing/subscription` returns the workspace's subscription (`plan` is `free` until
your code maps a price). Without workspaces the application has one subscription, its latest, for
all users: use workspaces when each customer pays for itself. An API token needs `billing:read`. Check `plan` and `status`
in your own code before you give access.

## Workspaces

In a workspace application, link each Stripe customer to its workspace when you create it, using
the operations database login: insert the `cus_...` id and workspace id into
`stripe_customer_workspace`. An event for an unknown customer answers `409`, so Stripe retries
after you link it. The customer, not the host name, decides the workspace.

## When something fails

| Symptom                | What to do                                                      |
| ---------------------- | --------------------------------------------------------------- |
| `401` from the webhook | `STRIPE_WEBHOOK_SECRET` is the signing secret of that endpoint. |
| `409` from the webhook | Link the customer to a workspace.                               |
| `plan` stays `free`    | Map the price in `onEvent`.                                     |
| Start names `STRIPE_*` | Set the secret.                                                 |
