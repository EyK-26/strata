# The application

`src/app.ts` defines your application. Files under `src/` are picked up from their folders.

```ts
// src/app.ts
import { defineApplication } from '@getstrata/framework/application';

import auth from './config/auth.ts';
import apiRoutes from './routes/api.ts';
import webRoutes from './routes/web.ts';

export default defineApplication({
	name: 'shop',
	frontend: 'react',
	auth,
	routes: { api: apiRoutes, web: webRoutes },
});

declare module '@getstrata/framework/routes' {
	interface RouteRegistry {
		api: typeof apiRoutes;
		web: typeof webRoutes;
	}
}
```

The `declare module` block lets `url()`, `route()` and `useForm` check route names.

| Option              | What it does                                                                    |
| ------------------- | ------------------------------------------------------------------------------- |
| `name`              | Required. Lower-case letters, digits and hyphens.                               |
| `frontend`          | `'react'` serves pages. Leave it out for a JSON API.                            |
| `auth`              | Accounts and [sign-in](auth.md). Without it, every visitor is anonymous.        |
| `tenancy`           | `'rls'` separates [workspaces](workspaces.md). Needs `auth`.                    |
| `routes`            | `{ api, web }`, see [routing](routing.md).                                      |
| `environmentSchema` | Your own settings, checked at start.                                            |
| `mail`, `storage`   | Replace the [mail](mail.md) or [file](storage.md) driver.                       |
| `billing`           | Stripe [subscriptions](billing.md).                                             |
| `webhooks`          | `true` serves outgoing [webhooks](webhooks.md).                                 |
| `language`          | One [language](language.md), or a function that chooses it.                     |
| `health`            | A function that receives the database and returns `false` when not ready.       |
| `http`              | `beforeAuthentication` and `renderError` hooks.                                 |
| `throttles`         | Your own [rate limits](routing.md#limits).                                      |
| `metrics`           | Serve [metrics](observability.md).                                              |
| `outbox`            | `maxAttempts` and `retryDelayMs` of [events](events.md).                        |
| `cache`             | `tenantScoped` and `invalidateOnModelWrite`, see [cache](cache.md).             |
| `notifications`     | The `database` store and `channels` of [notifications](notifications.md).       |
| `tenants`           | [Workspace](workspaces.md) lookup.                                              |
| `logging`           | [Log](observability.md) output and `authEvents`.                                |
| `runtimeGrants`     | Rights on [shared tables](workspaces.md#shared-tables-and-grants).              |
| `register`          | Declarations (such as `models`) in place of the folders, for bundles and tests. |

The environment sets the [queue](jobs.md#workers).

## Folders

| Path                          | A file exports                                         |
| ----------------------------- | ------------------------------------------------------ |
| `src/models/`                 | model classes                                          |
| `src/policies/`               | by default, a class that extends `Policy`              |
| `src/jobs/`                   | job classes                                            |
| `src/listeners/`              | by default, a [listener](events.md)                    |
| `src/observers/`              | [model observers](events.md)                           |
| `src/commands/`               | by default, a [command](commands.md#your-own-commands) |
| `src/providers/`              | by default, a service or an array of services          |
| `src/lang/`                   | by default, [texts](language.md)                       |
| `src/modules/<name>/index.ts` | by default, an `AppModule`                             |
| `src/schedule.ts`             | by default, the [schedule](schedule.md)                |
| `src/db/seed.ts`              | by default, the seed function                          |
| `src/db/migrations/`          | [migrations](migrations.md)                            |

Subfolders are read too, except inside `modules/`. Test files are skipped. Every start imports these files, so keep work out of the top level.

## Services

A service is something you create once and use in many places. Declare it in `src/providers/`:

```ts
// src/providers/receipts.ts
import { createServiceToken, ENVIRONMENT_TOKEN, service } from '@getstrata/framework/services';

export const RECEIPTS = createServiceToken<{ title(id: number): string }>('shop.receipts');

export default service(RECEIPTS, {
	dependencies: [ENVIRONMENT_TOKEN],
	create: (environment) => ({
		title: (id) => `${environment.APP_NAME} receipt ${id}`,
	}),
});
```

A controller receives all services in its constructor:

```ts
// src/http/controllers/ReceiptController.ts
import type { ModuleServices } from '@getstrata/framework/application';
import type { Context } from '@getstrata/framework/routes';

import { RECEIPTS } from '../../providers/receipts.ts';

export class ReceiptController {
	private readonly receipts;

	constructor(services: ModuleServices) {
		this.receipts = services.resolve(RECEIPTS);
	}

	show({ params }: Context) {
		return { title: this.receipts.title(Number(params.id)) };
	}
}
```

Jobs, listeners, commands and seeds receive them too. Your own service depends on one by its token:

| In `services`                            | Token                 |
| ---------------------------------------- | --------------------- |
| [`cache`](cache.md)                      | `CACHE_TOKEN`         |
| [`events`](events.md)                    | `EVENTS_TOKEN`        |
| [`logger`](observability.md)             | `LOGGER_TOKEN`        |
| [`mail`](mail.md)                        | `MAIL_TOKEN`          |
| [`notifications`](notifications.md)      | `NOTIFICATIONS_TOKEN` |
| [`storage`](storage.md)                  | `STORAGE_TOKEN`       |
| [`queue`](jobs.md)                       | `QUEUE_TOKEN`         |
| [`outbox`](events.md)                    | `OUTBOX_TOKEN`        |
| [`workspaces`](workspace-members.md)     | `WORKSPACES_TOKEN`    |
| [`billing`](billing.md)                  | `BILLING_TOKEN`       |
| [`url`](responses.md#links-in-mail)      | `URL_TOKEN`, a path   |
| [`signedUrl`](responses.md#signed-links) |                       |
|                                          | `ENVIRONMENT_TOKEN`   |

A service that opens a connection is a `resourceService`: `open` returns `{ ok: true, value }`
and `close` releases it when the application stops.

```ts
// src/providers/search.ts
import {
	createServiceToken,
	ENVIRONMENT_TOKEN,
	resourceService,
} from '@getstrata/framework/services';
import { RedisClient } from 'bun';

export const SEARCH = createServiceToken<RedisClient>('shop.search');

export default resourceService(SEARCH, {
	dependencies: [ENVIRONMENT_TOKEN],
	create: (environment) => ({
		name: 'search',
		open: async () => {
			const client = new RedisClient(environment.SEARCH_URL);
			await client.connect();
			return { ok: true, value: client };
		},
		close: (client) => client.close(),
	}),
});
```

## Settings

Settings come from the environment. Locally, Bun reads them from `.env`.

| Setting                                                         | Meaning                                                                                             |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `APP_ENV`                                                       | `local`, `development`, `dev`, `test`, `testing` or `ci`. Anything else, or nothing, is production. |
| `APP_URL`, `PORT`, `HOST`                                       | The public address and where the server listens.                                                    |
| `DATABASE_URL`                                                  | The login the application runs with.                                                                |
| `MIGRATION_DATABASE_URL`                                        | The login that changes the schema. Keep it away from the running server.                            |
| `REDIS_URL`                                                     | Needed by `CACHE_DRIVER=redis` and `QUEUE_DRIVER=redis`.                                            |
| `CACHE_DRIVER`, `QUEUE_DRIVER`, `MAIL_DRIVER`, `STORAGE_DRIVER` | Which driver to use.                                                                                |
| `SESSION_SECRET`, `TOKEN_HASH_PEPPER`, `KMS_ENCRYPTION_KEYRING` | Secrets. Never commit them.                                                                         |

`.env.example` lists every setting. `bun strata env:init` creates `.env` with fresh secrets, or adds
missing keys. Keep `.env` out of Git.

Declare your own settings, so that a wrong value stops the start:

```ts
// src/config/settings.ts
import { defineEnvSchema } from '@getstrata/framework/config';

export const settings = defineEnvSchema({
	REPORT_PAGE_SIZE: { integer: true, minimum: 1, default: '50' },
	REPORT_FROM_ADDRESS: { required: true },
});
```

Pass `environmentSchema: settings` to `defineApplication`. A service reads the typed values
with `resolveEnv(settings, environment)` from `@getstrata/framework/config`, where `environment` is that of
`ENVIRONMENT_TOKEN` and not `process.env`, so tests can change it.

Before you deploy, run `bun strata secrets:check` with your production environment.

## Modules

Group a larger feature in a module, with its own routes, models, policies, abilities, providers, jobs,
listeners, commands and schedule:

```ts
// src/modules/billing/index.ts
import type { AppModule } from '@getstrata/framework/application';
import { defineRoutes, get } from '@getstrata/framework/routes';

export default {
	name: 'billing',
	routes: defineRoutes({ status: get('/billing/status', () => ({ ok: true })) }),
} satisfies AppModule;
```

`bun strata make:module Billing` writes that file with no routes yet. `make:resource --crud` writes
models and controllers, in `src/models` and `src/http`.
To use a module from a package, re-export it: `export { default } from '@acme/billing';`.

## Feature flags

`defineFeatures` turns features on for some users or workspaces. It grants no permission.

```ts
import { defineFeatures } from '@getstrata/framework/config';

const flags = defineFeatures<{ workspace: number }>()({
	newEditor: ({ workspace }) => workspace === 12,
});

export const enabled = await flags.for({ workspace: 12 }).active('newEditor');
```

## Update the framework

```sh
bun update --latest @getstrata/framework
bun run check
bun run test
```

Then build, run `bun strata migrate`, and restart the server and workers.

## When something fails

| Message                                              | What to do                                           |
| ---------------------------------------------------- | ---------------------------------------------------- |
| `Invalid environment:` and a list of names           | Set each named variable.                             |
| `Cannot load src/...: Unexpected ...`                | Fix the syntax error in that file.                   |
| A start refuses a file that exports nothing expected | Export what the folder table says, or move the file. |
| `Service "..." is not registered.`                   | Put the declaration in `src/providers/`.             |
