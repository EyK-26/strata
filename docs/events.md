# Events

A listener is a file in `src/listeners`. Dispatch an event and the listeners run. Three kinds exist.

```sh
bun strata make:listener NotifyShipping --event order.shipped --durable
bun strata event:list
```

```ts
// src/listeners/orderPlaced.ts
import { defineEventListener } from '@getstrata/framework/listeners';

export default defineEventListener('order.placed', async (payload, { signal }, { logger }) => {
	signal.throwIfAborted();
	logger.info('order placed', { payload });
});
```

```ts
// src/commands/PlaceOrder.ts
import type { NamedCommand } from '@getstrata/framework/application';

export default {
	name: 'order:place',
	description: 'Dispatch an event',
	async run({ services }) {
		await services.events.dispatch('order.placed', { id: 1 });
	},
} satisfies NamedCommand;
```

`dispatch` runs the listeners in this process and waits. If any fails, it throws an `AggregateError` with the message `Event dispatch failed.` A crash loses the event.

## Model events

```ts
// src/listeners/productCreated.ts
import { defineModelListener } from '@getstrata/framework/listeners';

import { Product } from '../models/Product.ts';

export default defineModelListener(Product, 'created', async (row, _context, { logger }) => {
	logger.info('product created', { id: row.id });
});
```

Actions are `created`, `updated`, `deleted`, `restored` and `force-deleted`. Model listeners see single saves only. `insertMany`, query `update` and `delete`, and `DB.table` writes do not fire them.

## Durable events

Use these when the work must happen even if the process stops. The event is written in the same transaction as your change.

```ts
// src/listeners/notifyShipping.ts
import { defineDurableListener } from '@getstrata/framework/listeners';

export default defineDurableListener({
	name: 'notify-shipping',
	event: 'order.shipped',
	async handle(event, { signal }, { logger }) {
		signal.throwIfAborted();
		logger.info('ship', { id: event.id, payload: event.payload });
	},
});
```

```ts
// src/commands/ShipOrder.ts
import type { NamedCommand } from '@getstrata/framework/application';
import { DB } from '@getstrata/framework/database';

export default {
	name: 'order:ship',
	description: 'Publish a durable event',
	async run({ withDatabase, services }) {
		await withDatabase(() =>
			DB.transaction(async (tx) => {
				await services.outbox.publish(tx, 'order.shipped', { id: 1 });
			}),
		);
	},
} satisfies NamedCommand;
```

Run a worker to deliver them:

```sh
bun strata outbox:work
```

Delivery is at least once and in no order: make listeners safe to repeat. Publishing needs at least one durable listener for the name. `OUTBOX_CONCURRENCY` (1 to 256, default 1) is how many deliveries one worker runs at once. Set `DB_POOL_MAX` above it: a delivery can hold one connection while its lease is renewed on another.

A chain is the next event, published in the listener's transaction. An `id` makes an event happen once: publishing the same `id` again with the same content does nothing, and with other content throws. Here `order.invoiced` has a durable listener of its own.

```ts
// src/listeners/invoiceOrder.ts
import { DB } from '@getstrata/framework/database';
import { defineDurableListener } from '@getstrata/framework/listeners';

export default defineDurableListener({
	name: 'invoice-order',
	event: 'order.shipped',
	async handle(event, _context, { outbox }) {
		await DB.transaction(async (tx) => {
			await outbox.publish(tx, 'order.invoiced', event.payload, { id: `invoiced.${event.id}` });
		});
	},
});
```

## Failed deliveries

| Setting in `defineApplication` | Default                                                |
| ------------------------------ | ------------------------------------------------------ |
| `outbox.maxAttempts`           | 5                                                      |
| `outbox.retryDelayMs`          | 1000, doubled after each failure, at most five minutes |

The defaults give up after about 15 seconds. Raise them to cover an outage of the service a listener calls.

| Command                                 | Does                                                                                                                       |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `outbox:failed [limit]`                 | Lists failed deliveries, and those that wait for a listener that is not registered.                                        |
| `outbox:retry <event-id> <listener>`    | Runs a failed one again. Check that repeating it is safe.                                                                  |
| `outbox:forget <event-id> <listener>`   | Deletes one that is not to run. `--listener <name>` deletes them for every event.                                          |
| `outbox:prune [retention-days] [limit]` | Deletes completed events older than `retention-days` (default 7, at least 1), at most `limit` (1000) per run. Schedule it. |

A worker leaves the deliveries of a listener you renamed or removed alone. Register it again under its name, or forget them. `outbox:forget` keeps a delivery that a worker is running, and one of a registered listener that has not failed.

After an event is pruned or forgotten, the same event id can be published again. A script can do the same through `(await bootApplication(app)).outboxOperations`: `getDelivery`, `listFailed`, `listUnregistered`, `retry`, `forget`, `pruneCompleted`. With workspaces, these act across all of them: authorize the operator first.

## Observers

An observer watches the records of one model. `bun strata make:observer Product` writes `src/observers/ProductObserver.ts`, which the application discovers:

```ts fragment
// src/observers/ProductObserver.ts
import { defineObserver } from '@getstrata/framework/listeners';

import { Product } from '../models/Product.ts';

export default defineObserver(Product, {
	creating(product) {
		return product.get('name') !== '';
	},
	created(product, { logger }) {
		logger.info('product created', { id: product.get('id') });
	},
});
```

The hooks are `creating`, `created`, `updating`, `updated`, `saving`, `saved`, `deleting`, `deleted`, `forceDeleting`, `forceDeleted`, `restoring` and `restored`. `false` from a `creating`, `updating`, `saving`, `deleting`, `forceDeleting` or `restoring` hook cancels the write; `create` then throws.

Hooks run as part of the write, before any surrounding transaction commits. Inside `DB.transaction`, a hook that throws undoes the write. Without one, the write is already stored when `created`, `updated`, `saved` or `deleted` runs, and a throw there leaves the row. Use `tx.afterCommit` or a [job](jobs.md) for effects that need committed data.

## What goes wrong

| Message                                           | Fix                                                                   |
| ------------------------------------------------- | --------------------------------------------------------------------- |
| `No durable listeners registered for this event.` | Add a `defineDurableListener` for the name, or use `events.dispatch`. |
| `Event dispatch failed.`                          | A listener threw. The errors are in the `AggregateError`.             |
| A durable listener never runs                     | Start `outbox:work`.                                                  |
