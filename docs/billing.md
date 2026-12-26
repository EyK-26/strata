# Billing

The framework keeps each owner's Stripe subscription current: the workspace's in a workspace
application, the user's otherwise.

```sh
bun strata install billing
bun strata migrate
```

This adds `billing: true` and a migration. A new app takes `--billing`.

The example is for a token API (`bunx create-strata shop --frontend api --billing`). Set
`STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`, and name the plan of each price:

```ts
// src/app.ts
import { defineApplication } from '@getstrata/framework/application';

import auth from './config/auth.ts';
import apiRoutes from './routes/api.ts';

export default defineApplication({
	name: 'shop',
	auth,
	routes: { api: apiRoutes },
	billing: { plans: { price_123: 'pro' } },
});

declare module '@getstrata/framework/routes' {
	interface RouteRegistry {
		api: typeof apiRoutes;
	}
}
```

Create the Stripe customer on your server:

```ts
// src/billing/stripe.ts
export async function createStripeCustomer(): Promise<string> {
	const response = await fetch('https://api.stripe.com/v1/customers', {
		method: 'POST',
		headers: { authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` },
	});

	if (!response.ok) {
		throw new Error(`Stripe answered ${response.status}.`);
	}

	return ((await response.json()) as { id: string }).id;
}
```

Link the customer, then read the plan where a feature needs it:

```ts
// src/routes/api.ts
import type { ModuleServices } from '@getstrata/framework/application';
import { ForbiddenError } from '@getstrata/framework/errors';
import { defineRoutes, get, post } from '@getstrata/framework/routes';

import { createStripeCustomer } from '../billing/stripe.ts';

class BillingController {
	constructor(private readonly services: ModuleServices) {}

	async start() {
		const { billing } = this.services;

		// Create one only where none is linked, so a second call leaves no orphan in Stripe.
		await billing.linkCustomer((await billing.customer()) ?? (await createStripeCustomer()));

		return { linked: true };
	}

	async report() {
		const { plan } = await this.services.billing.subscription();

		if (plan !== 'pro') {
			throw new ForbiddenError('The report needs the pro plan.');
		}

		return { rows: [] };
	}
}

// A token needs an ability on every route; a browser session does not.
const access = { auth: 'required', tokenAbility: 'billing:read' } as const;

export default defineRoutes({
	start: post('/billing/start', [BillingController, 'start'], access),
	report: get('/report', [BillingController, 'report'], access),
});
```

Ask for `billing:read` when you [issue the token](auth.md). With workspaces, restrict `start` with
an [`ability`](authorization.md) to those who may pay. In Stripe, send `customer.subscription.created`, `updated` and
`deleted` to `POST /billing/webhooks/stripe`.

## Link a customer

`linkCustomer('cus_...')` links to the current workspace, or to the signed-in user, and
`customer()` returns the linked id or `null`. Pass only an id your server got from Stripe, never
one from a request. An owner has one customer. The same pair again does nothing; a customer or an
owner linked elsewhere is refused with `409`, and a request nobody signed in to with `401`. With
workspaces, a signed-in account that is no member is refused with `403`.

Outside a request, name the owner: without workspaces, pass the user id
(`linkCustomer('cus_...', userId)`, `subscription(userId)`); with workspaces, use a workspace job or
`withWorkspace(id, ...)`, without a user id. The same holds for a webhook of your own: link in a
workspace job.

`linkCustomer` never moves a link. Move one in the database: update `user_id` in `stripe_customer`,
or with workspaces `tenant_id`, as the [operations login](database-roles.md). The subscriptions
follow.

## Read the subscription

`subscription()` returns `{ plan, status, periodEnd, stripeSubscriptionId }`, and
`GET /api/v1/billing/subscription` the same for the caller. Of several subscriptions, one that gives
a plan is shown, then `active` or `trialing` before `past_due`, then the latest.

The plan is the price's while the `status` is `active`, `trialing` or `past_due` (Stripe is
retrying a payment), and `free` otherwise, or with no subscription (`none`). To cut access at the
first failed payment, check `status` too. `periodEnd` is informational.

A price that `plans` does not name gives plan `free` and logs a warning. The price ids are stored,
so a change to `plans` applies at once.

## Your own work

`billing: { plans, onEvent }` runs `onEvent(event, ports)` once per new subscription event, after
storing it, in the same transaction. A throw rolls both back.

## The webhook

A signature that does not match `STRIPE_WEBHOOK_SECRET` is `401`, a malformed subscription event `400`, an unlinked customer `409`, and a
missing `STRIPE_WEBHOOK_SECRET` `503`; Stripe retries. Other events are acknowledged and
ignored. A repeated event answers `duplicate: true`. Older events never overwrite newer ones, and a
canceled subscription stays canceled.

## Delete an owner

Deleting the user or workspace deletes its link and subscriptions, but not in Stripe: cancel there
first, or it keeps charging. A soft delete keeps them.
