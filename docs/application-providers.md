# Application services

A file in `src/providers` exports by default one service declaration, or an array of them: `service`, `resourceService` or `valueService`. A service is a token and a `create`; `dependencies` lists the tokens `create` receives, and the lifetime is the application's, the only one `providers` accepts. Use `resourceService` when the service must be opened or shut down: the application calls its `stop`, `drain`, `flush` and `close`, each service before those it depends on.

```ts
import {
	createServiceToken,
	ENVIRONMENT_TOKEN,
	MAIL_TOKEN,
	service,
} from '@getstrata/framework/services';

export const WELCOME = createServiceToken<(to: string) => Promise<void>>('shop.welcome');

const welcome = service(WELCOME, {
	dependencies: [MAIL_TOKEN, ENVIRONMENT_TOKEN],
	create: (mail, environment) => (to) =>
		mail.send({ to, subject: `Welcome to ${environment.APP_NAME}`, body: 'Hello' }),
});

export default welcome;
```

A token has one owner: a boot refuses a declaration for a token that the framework or another provider already provides. Every boot mode registers these declarations, and their tokens resolve wherever the application runs code: `services.resolve(token)` in controllers, jobs, listeners, commands, seeds and module schedules.

### Framework services

Each token is exported by `@getstrata/framework/services`.

| Token               | Service                                                   |
| ------------------- | --------------------------------------------------------- |
| `MAIL_TOKEN`        | The mail sender, also used for account mail               |
| `CACHE_TOKEN`       | The application cache                                     |
| `STORAGE_TOKEN`     | File storage                                              |
| `QUEUE_TOKEN`       | Job dispatch                                              |
| `EVENTS_TOKEN`      | In-process events                                         |
| `LOGGER_TOKEN`      | The application log                                       |
| `OUTBOX_TOKEN`      | `publish` durable events                                  |
| `ENVIRONMENT_TOKEN` | The frozen environment of this boot                       |
| `URL_TOKEN`         | The URL of a named route, outside a request               |
| `BILLING_TOKEN`     | Whether billing is enabled, and the Stripe webhook secret |

A test replaces any registered service by its token: `useApplication({ services: [valueService(TOKEN, fake)] })`. A token no service registers fails the boot. The logger is the exception: framework log lines do not go through `LOGGER_TOKEN`, so capture them with `logging.sink` in `defineApplication`.

A module in `src/modules` declares the services of its feature the same way, in its
`providers`:

```ts
import type { AppModule } from '@getstrata/framework/application';
import { createServiceToken, resourceService } from '@getstrata/framework/services';

const FEED = createServiceToken<{ connected: boolean }>('billing.feed');

const billing: AppModule = {
	name: 'billing',
	providers: [
		resourceService(FEED, {
			create: () => ({
				name: 'billing.feed',
				open: () => ({ ok: true, value: { connected: true } }),
				close: (feed) => {
					feed.connected = false;
				},
			}),
		}),
	],
};

export default billing;
```

A service that fails to open fails the boot before any transport starts, and the resources
acquired so far are closed.

## Injecting services into handlers

Declare each service once, in `src/providers` or in a module. A controller resolves
its tokens in its constructor. The handlers of `defineJob`, `defineModelListener`,
`defineEventListener` and `defineDurableListener` receive `services` as their last
argument and resolve a token with `services.resolve(token)`, typed by the token.

```ts
import { type ModuleServices } from '@getstrata/framework/application';
import { type Context, defineRoutes, get } from '@getstrata/framework/routes';
import { createServiceToken, service } from '@getstrata/framework/services';

export const RECEIPTS = createServiceToken<{ format(id: string): string }>('shop.receipts');

export const receipts = service(RECEIPTS, {
	create: () => ({ format: (id) => `Receipt ${id}` }),
});

class ReceiptController {
	private readonly receipts: { format(id: string): string };

	constructor(services: ModuleServices) {
		this.receipts = services.resolve(RECEIPTS);
	}

	show({ params }: Context) {
		return { receipt: this.receipts.format(params.id ?? '') };
	}
}

export const receiptRoutes = defineRoutes({
	receipt: get('/receipts/:id', [ReceiptController, 'show'], { auth: 'required' }),
});
```

Model listeners resolve them in the post-commit callback and use
`context.execution.signal` for its cancellation budget. Use the context's
selected database capability for persistence. The application owns the lifetime
of every declared service.

In-process listeners declared with `defineEventListener` subscribe during
application startup and resolve application-lifetime services. They run in
the call to `dispatch(event, payload, signal?)`. Their context signal follows
application shutdown and the optional publisher signal. Use
`defineDurableListener` with the SQL outbox for deliveries that need their own
execution, cancellation and retries. Its handler receives the durable event,
delivery context and `services`.
