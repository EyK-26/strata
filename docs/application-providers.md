# Authoring application providers

Use `defineProvider` to group service declarations with startup work. It produces the `ProviderDefinition` accepted by `createApplication`'s `providers` and by `defineApp` boots' `providers` option.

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

The generated starter delegates service assembly to `defineApp`. Add application providers through its `providers` option using the declaration above; plain `ProviderDefinition` objects, top-level `services`, `overrides` and resource declarations work the same way. `defineProvider` does not replace the bootstrap `ServiceProvider` contract (`register` and `boot` hooks with a `ProviderContext`). Module providers and the providers returned by `defineApp`'s `createContextProviders` and `createViewProvider` use it, and one framework provider runs all of their `register` hooks during setup and all of their `boot` hooks during boot.

`defineApp` is the only way to run `ServiceProvider`s: there is no separate provider-based startup path. Each boot runs the framework's own providers first, then the providers of each discovered module in module order, then the boot's `createContextProviders` and `createViewProvider` providers. A module lists its providers in `providers`:

```ts
import type { AppModule } from '@getstrata/bootstrap/contracts';

const billing: AppModule = {
	name: 'billing',
	providers: [
		{
			name: 'billing.webhooks',
			register({ container, onCleanup }) {
				// Bind this module's services; onCleanup(callback, 'drain' | 'flush') joins the
				// application's shutdown phases, and plain onCleanup(callback) runs at close.
			},
			boot({ dependencies }) {
				// Every provider's register hook has completed here.
			},
		},
	],
};

export default billing;
```

A provider that throws during `register` or `boot` fails the boot before any transport starts, and the resources acquired so far are closed.

## Injecting services into handlers

Register each service once in `defineApp`'s `providers` or the boot's `services`.
Declare the tokens a handler needs as a named `dependencies` record. TypeScript
infers the injected values from the tokens. `defineJob`, `defineModelListener`,
`defineEventListener`, `defineDurableListener` and `kernel.routeWithServices`
use the same named dependency pattern.

```ts
import type { HttpKernel } from '@getstrata/bootstrap/httpKernel';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { defineProvider, service } from '@getstrata/core/runtime/application';

export const RECEIPTS = createServiceToken<{ format(id: string): string }>('shop.receipts');

export const receiptProvider = defineProvider({
	name: 'shop.receipts',
	services: [
		service(RECEIPTS, {
			lifetime: 'application',
			dependencies: [],
			create: () => ({ format: (id) => `Receipt ${id}` }),
		}),
	],
});

// The route factory receives the boot's kernel.
export function receiptRoute(kernel: HttpKernel) {
	return kernel.routeWithServices(
		{ receipts: RECEIPTS },
		(request, _ports, { receipts }) => {
			const id = new URL(request.url).searchParams.get('id');
			return id ? new Response(receipts.format(id)) : new Response(null, { status: 400 });
		},
		{ auth: 'required' },
	);
}
```

Business routes and workers resolve dependencies in their admitted execution.
Model listeners resolve them in the post-commit callback and use
`context.execution.signal` for its cancellation budget. Use the context's
selected database capability for persistence. The application owns the lifetime
of every declared service and closes execution-scoped resources after the
request, attempt or delivery settles.

In-process listeners declared with `defineEventListener` subscribe during
application startup and accept application-lifetime dependencies. They run in
the call to `dispatch(event, payload, signal?)`. Their context signal follows
application shutdown and the optional publisher signal. Use
`defineDurableListener` with the SQL outbox for deliveries that need their own
execution, cancellation and retries. Its handler receives the durable event,
delivery context and typed services.
