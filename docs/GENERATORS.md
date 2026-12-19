# Application generators

Run `bun strata help` in your application to list the installed commands. Each generator has its own `--help`. Generated files belong to your application. Review them before registering routes, running migrations or enabling delivery.

## Start a feature

```bash
bun strata make:model Product -mfsc --resource
bun strata make:request StoreProduct
bun strata make:resource Product
bun strata make:test ProductTest
bun strata make:test PricingTest --unit
```

By default, `make:model` creates only the model. Combine flags to add files in the same operation.

| Option                 | File added for Product                             |
| ---------------------- | -------------------------------------------------- |
| `-m` or `--migration`  | `src/db/migrations/<timestamp>_create_products.ts` |
| `-f` or `--factory`    | `src/db/factories/ProductFactory.ts`               |
| `-s` or `--seeder`     | `src/db/seeders/ProductSeeder.ts`                  |
| `-c` or `--controller` | `src/http/controllers/ProductController.ts`        |
| `--resource`           | Includes a controller with resource actions        |

The model bundle refuses to overwrite an existing file. You can group related classes with a name like `Shop/Product`. The table migration stays in the migration directory. Review the primary key and tenant policy, add your columns and the matching model fields, and choose which fields clients can set through `$fillable`. Add the class to `src/models/register.ts` and apply the migration with `bun strata migrate`.

Use `bun strata make:controller ProductController --resource` when you already have the model. Resource actions start with HTTP 501 until you implement them. Register `index`, `show`, `store`, `update` and `destroy` on your routes as needed. Applications with server views also get `create` and `edit`. The separate `make:resource` command builds the JSON representation. For example, `ProductResource(product).toResponse()` exposes only the ID until you select more fields.

## Command reference

Prefix each example with `bun strata`. The application generators accept relative names and preserve an existing suffix such as `Seeder` in `ProductSeeder`.

| Example                                  | Location                     | How to use it                                                                                                                                                                                                               |
| ---------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `make:model Product`                     | `src/models`                 | Add the model to the application model list.                                                                                                                                                                                |
| `make:migration create_products`         | `src/db/migrations`          | Define both directions and run migrations explicitly.                                                                                                                                                                       |
| `make:factory Product`                   | `src/db/factories`           | Use Product or ProductFactory. Create the model first and supply defaults and persistence.                                                                                                                                  |
| `make:seeder Product`                    | `src/db/seeders`             | Call `await ProductSeeder(selected)` inside the development seed transaction in `src/db/seed.ts`. The seed runs in the booted application, so every registered model is available. Use the session argument for all writes. |
| `make:observer Product`                  | `src/observers`              | Add `static $observers = [ProductObserver]` to the model. Include `ProductObserverService` in a provider's `services`.                                                                                                      |
| `make:controller Product`                | `src/http/controllers`       | Bind actions to web or API routes.                                                                                                                                                                                          |
| `make:middleware Trace`                  | `src/http/middleware`        | Add `TraceMiddleware` to the desired middleware chain.                                                                                                                                                                      |
| `make:request StoreProduct`              | `src/http/requests`          | Define the validation schema for the action.                                                                                                                                                                                |
| `make:rule Reference`                    | `src/rules`                  | Include `ReferenceRule` in the field's validation rules.                                                                                                                                                                    |
| `make:exception InvalidProduct`          | `src/exceptions`             | Choose an HTTP status and client-safe message.                                                                                                                                                                              |
| `make:resource Product`                  | `src/http/resources`         | Return the selected response fields from your API.                                                                                                                                                                          |
| `make:policy Product`                    | `src/policies`               | Define and register the authorization policy.                                                                                                                                                                               |
| `make:view products/index`               | `resources/js/Pages`         | Render a React page in an application with server views.                                                                                                                                                                    |
| `make:event OrderPlaced`                 | `src/events`                 | Call `await new OrderPlaced(id).dispatch(events)` with your application's dispatcher.                                                                                                                                       |
| `make:listener SendReceipt order-placed` | `src/listeners`              | Supply an event name. For a model event use its table and action, for example categories.created.                                                                                                                           |
| `make:mail Receipt`                      | `src/mail`                   | Pass `ReceiptMail(to, subject, markdown)` to a configured mail sender.                                                                                                                                                      |
| `make:notification Receipt`              | `src/notifications`          | Deliver `new ReceiptNotification(subject, body)` using a configured mail channel.                                                                                                                                           |
| `make:job SendReceipt`                   | `src/jobs`                   | Implement SendReceiptJob.ts and start the worker for asynchronous delivery.                                                                                                                                                 |
| `make:provider Catalog`                  | `src/providers`              | Add `CatalogProvider` to the `providers` array in `defineApp`.                                                                                                                                                              |
| `make:command RefreshCatalog`            | `src/cli/commands`           | Choose the command name in `src/cli/register.ts`.                                                                                                                                                                           |
| `make:test ProductTest`                  | `tests/feature`              | Replace the pending test with a behavior assertion. Use `--unit` for `tests/unit`.                                                                                                                                          |
| `make:module Catalog`                    | Configured modules directory | Group the model, controller and routes by domain.                                                                                                                                                                           |

Events, messages and observers can be generated without provisioning a mail service, connecting to Redis or changing the application configuration. Choose delivery channels and register dependencies when the feature needs them. Keep observer work safe for transaction rollback.

To expose a custom CLI command, add a loader to the existing `commands` object in `src/cli/register.ts`.

```ts
"catalog:refresh": async () =>
  (await import("./commands/RefreshCatalogCommand.ts")).RefreshCatalogCommand,
```

Run it with `bun strata catalog:refresh`.

## Module tables

In a non-tenanted app, `bun strata make:module BlogPost` uses the same `blog_posts`
table as `make:model BlogPost`. Collection routes and abilities use `blog-posts`.
It also writes `<timestamp>_create_blog_posts.ts`, which creates the table with an `id`
primary key and a `name` column through the schema builder, in the same template as
`make:model -m`; its rollback refuses while the table holds rows. Review it before running
`bun strata migrate`. In an RLS app, `make:module BlogPost --rls`
generates its own migration for `module_blog_post`. The singular `module_` prefix is
reserved for these per-module RLS tables: `make:model` (derived names and `--table`),
`make:module` without `--rls` and `make:migration create_module_…` refuse a table that
starts with `module_`, so no other generator can produce a colliding table.

## Enable module access

`bun strata make:module Product` generates a module that registers its own model and
grants its own abilities, so creating it edits no central file. Its `index.ts` declares:

```ts
const productModule: AppModule = {
	name: 'product',
	models: [Product],
	abilities: {
		admin: [
			'products:list',
			'products:view',
			'products:create',
			'products:update',
			'products:delete',
		],
	},
	policies: { product: new ProductPolicy() },
	// routes, ...
};
```

The module's policy denies every action by default, so after migrating the table,
enable each action in **both** places below.
Standalone `make:policy` files also deny by default and need explicit registration.

1. Choose who holds each ability in the module's `abilities`. `admin` abilities go to
   administrators; `member` abilities go to every member and to administrators. Each
   ability has one owner: boot refuses an ability that two modules declare, that one
   module lists twice, or that the application's `roleAbilities` already grants, and a
   model that two modules, or a module and the application, register.

   With `make:module Product --rls`, the module grants those abilities to workspace
   administrators and owners instead:

   ```ts
   abilities: {
   	workspace: {
   		admin: [
   			'products:list',
   			'products:view',
   			'products:create',
   			'products:update',
   			'products:delete',
   		],
   	},
   },
   ```

   A workspace grant names the least role that receives it: `workspace.admin` reaches
   workspace administrators and owners, `workspace.owner` owners only. A module's
   `member` abilities reach every workspace role, since workspace grants extend the
   member abilities. A request in a workspace carries the selected workspace role's
   grants, so a module's `admin` abilities would not reach it: boot refuses them in an
   application with `workspaceGrants`, naming the module, and asks for
   `abilities.workspace.admin` or `abilities.workspace.owner` instead. A module generated
   without `--rls` declares `admin`, so in such an application generate it with `--rls`
   or move its abilities. In an application without `workspaceGrants`, `admin` abilities
   reach platform administrators as before. A platform administrator still needs
   workspace access. API tokens must also include the required scopes.
   Boot adds the module's workspace grants to `workspaceGrants` in `src/config/auth.ts`
   and refuses an ability both declare. It refuses workspace grants in an application
   whose tenancy is `none` or whose auth defines no `workspaceGrants`, and a custom
   `auth.create` must merge or refuse the `moduleWorkspaceGrants` it receives.

2. Implement the corresponding methods in `src/modules/product/policies/ProductPolicy.ts`.
   For example, in the non-tenanted app above, `create(user: AuthUser | null)`
   can return `user?.role === 'admin'`. Decide separately for each of `viewAny`,
   `view`, `update` and `delete`. Use the loaded model for record-specific decisions.
   Both HTML and API collections require `products:list` and call `viewAny(user)`.
   That decision authorizes the entire list. Scope the query
   and cache to the permitted audience before returning filtered results.
   The detail route requires `products:view` and calls `view(user, product)` with
   the loaded model. A policy that does not define `viewAny` denies every list.
