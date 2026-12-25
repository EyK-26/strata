# Authoring application providers

Use `defineProvider` to group service declarations with startup work. It produces the `ProviderDefinition` accepted by `createApplication`'s `providers`. An application defined with `defineApplication` declares plain services instead: see [application services](#application-services).

```ts
import { createServiceToken } from '@getstrata/core/contracts/token';
import { createApplication, defineProvider, service } from '@getstrata/core/runtime/application';

const GREETING = createServiceToken<{ text: string }>('greeting');
const greetingProvider = defineProvider({
	name: 'app.greeting',
	services: [
		service(GREETING, {
			lifetime: 'application',
			dependencies: [],
			create: () => ({ text: 'Hello' }),
		}),
	],
	setup(scope) {
		console.log(scope.resolve(GREETING).text);
	},
	boot(scope) {
		// All provider setup hooks have completed here.
		console.log(`Ready to start transports for ${scope.applicationId}`);
	},
});

const app = createApplication({ providers: [greetingProvider] });
await app.start();
await app.stop();
```

Bindings are declarations, not imperative registration calls. The application's service graph compiles all top-level and provider bindings together when constructing the application, validates duplicates, dependency cycles and lifetimes, and initializes application bindings before provider setup. `overrides` replaces bindings only where it names them explicitly. Provider arrays and hooks are snapshotted; service payload objects remain caller-owned.

Startup runs all provider `setup` hooks in `requires` order, then all provider `boot` hooks in that order, then transports. A failed setup skips every boot hook. A failed boot skips transports. Transport definitions may also declare a boot hook, which follows that transport's setup. `requires` orders startup hooks; service `dependencies` separately declares the typed service graph. Neither ordering mechanism introduces lazy resolution or request-time reflection.

Each hook receives a fresh leased `ProviderScope`. Its `resolve` and `acquire` access expires when that hook settles. Use `resourceService` for owned service bindings or `scope.acquire` for startup resources; cleanup, cancellation, retained ownership and shutdown ordering stay with the application that owns the provider. Never open resources inside a pure service factory. Long-running servers and workers belong in transports. Resources acquired by setup and boot share the provider's resource group.

## Application services

A file in `src/providers` exports by default one service declaration, or an array of them: `service`, `resourceService`, `valueService` or `aliasService`. A service is a token and a `create`; `dependencies` lists the tokens `create` receives, and the lifetime is the application's, the only one `providers` accepts. Use `resourceService` when the service must be opened or shut down: the application calls its `stop`, `drain`, `flush` and `close`, each service before those it depends on.

```ts
import { APPLICATION_ENVIRONMENT } from '@getstrata/bootstrap/application';
import { CORE_MAIL_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { service } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';

export const WELCOME = createServiceToken<(to: string) => Promise<void>>('shop.welcome');

const welcome = service(WELCOME, {
	dependencies: [CORE_MAIL_TOKEN, APPLICATION_ENVIRONMENT],
	create: (mail, environment) => (to) =>
		mail.send({ to, subject: `Welcome to ${environment.APP_NAME}`, body: 'Hello' }),
});

export default welcome;
```

A token has one owner: a boot refuses a declaration for a token that the framework or another provider already provides. Every boot mode registers these declarations, and their tokens resolve wherever the application runs code: job and listener `dependencies`, `context.services` in jobs and durable listeners, and `services.resolve(token)` in controllers, commands and module schedules.

### Framework services

| Token                     | Service                                                            | Import from                               |
| ------------------------- | ------------------------------------------------------------------ | ----------------------------------------- |
| `CORE_MAIL_TOKEN`         | `MailSender`, also used for account mail                           | `@getstrata/core/contracts/serviceTokens` |
| `CORE_CACHE_TOKEN`        | The application cache                                              | `@getstrata/core/contracts/serviceTokens` |
| `CORE_STORAGE_TOKEN`      | `Storage`                                                          | `@getstrata/core/contracts/serviceTokens` |
| `CORE_QUEUE_TOKEN`        | `QueueDispatcher`                                                  | `@getstrata/core/contracts/serviceTokens` |
| `CORE_EVENT_BUS_TOKEN`    | `EventDispatcher` for in-process events                            | `@getstrata/core/contracts/serviceTokens` |
| `CORE_LOGGER_TOKEN`       | `LogWriter`                                                        | `@getstrata/core/contracts/serviceTokens` |
| `APPLICATION_OUTBOX`      | `publish` durable events                                           | `@getstrata/bootstrap/application`        |
| `APPLICATION_INVOKE`      | Run one unit of database work under the application's access rules | `@getstrata/bootstrap/application`        |
| `APPLICATION_ENVIRONMENT` | The frozen environment of this boot                                | `@getstrata/bootstrap/application`        |
| `APPLICATION_URL`         | The URL of a named route, outside a request                        | `@getstrata/bootstrap/application`        |

A service may keep `APPLICATION_INVOKE` and call it while the application serves, but not in its `open`, `stop`, `drain`, `flush` or `close`.

A test replaces any registered service by its token: boot with `testing: { services: [valueService(CORE_MAIL_TOKEN, fake)] }` (or pass `services` to `createTestApp`). A token no service registers fails the boot. The logger is the exception: framework log lines do not go through `CORE_LOGGER_TOKEN`, so capture them with `logging.sink` in `defineApplication`.

A module in `src/modules` declares the services of its feature the same way, in its
`providers`:

```ts
import type { AppModule } from '@getstrata/bootstrap/contracts';
import { resourceService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';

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
its tokens in its constructor. `defineJob`, `defineModelListener`,
`defineEventListener` and `defineDurableListener` declare the tokens their handler
needs as a named `dependencies` record, and TypeScript infers the injected values.

```ts
import { type Context, defineRoutes, get, type ModuleServices } from '@getstrata/bootstrap/routes';
import { service } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';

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

Business routes and workers resolve dependencies in their admitted execution.
Model listeners resolve them in the post-commit callback and use
`context.execution.signal` for its cancellation budget. Use the context's
selected database capability for persistence. The application owns the lifetime
of every declared service and closes execution-scoped resources after the
request, attempt or delivery settles. Execution-scoped services belong to
`createApplication` compositions.

In-process listeners declared with `defineEventListener` subscribe during
application startup and accept application-lifetime dependencies. They run in
the call to `dispatch(event, payload, signal?)`. Their context signal follows
application shutdown and the optional publisher signal. Use
`defineDurableListener` with the SQL outbox for deliveries that need their own
execution, cancellation and retries. Its handler receives the durable event,
delivery context and typed services.
