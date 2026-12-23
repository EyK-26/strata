# Application generators

Run `bun strata help` in your application to list the installed commands. Each generator has its own `--help`. Generated files belong to your application. Review them before registering routes, running migrations or enabling delivery.

## Generate a CRUD API

```bash
bun strata make:resource Product --crud
```

`bun strata make:model Product -a` (or `--all`) generates the same bundle.
Use the full model option alone with a name. The bundle includes a model,
migration, factory, seeder, controller, separate create and update requests,
JSON presenter, policy, route factory and tests. The generated default
`src/modules/resource-products/index.ts` registers the model, policy and
routes through module discovery at boot. `--crud --register` explicitly
selects the same behavior. If you have replaced directory discovery with an
explicit manifest, include this module in your manifest.

1. Review the schema and run `bun strata migrate`. The generated table has a
   numeric `id`, `name` and timestamps. The list is paginated in ascending `id`
   order. The API supports create, read, update and delete. The collection
   uses the configured API prefix such as `/api/v1/products`.
2. Run `bun run db:migrate:test` and `bun test tests/feature/ProductResource.test.ts`.
   The test makes real HTTP requests: a guest gets 401, a signed-in member gets 403
   while the test makes the policy deny, and with the policy allowing, the record is
   created, listed, read, updated and deleted. It sets the policy's answers itself, so
   it holds after you edit the policy, and it removes its user and record. It signs in with a session in React apps and
   with a bearer token in API apps. Edit `ProductPolicy` to authorize individual
   actions; it denies every one by default. The module grants members the token
   abilities `products:list`, `:view`, `:create`, `:update` and `:delete`, so an API
   token can request them at login. A token without the ability gets 403, for example
   `{ "abilities": ["products:list", "products:view"] }` reads but cannot write. [Resource abilities](BUILDING-APPS.md#resource-abilities)
3. Customize `StoreProductRequest` and `UpdateProductRequest`. The update
   request inherits the store rules until you choose different constraints.
   OpenAPI uses the request and presenter definitions from the feature.
   Import the seeder in `src/db/seed.ts` only when you want example data.

Clients must include the detail route's current `ETag` as `If-Match` on updates
and deletes. Update the validator if the presenter starts including data outside the
record. For RLS applications, the migration scopes the table by workspace and
the controller uses the request's selected database session.
[Conditional requests](NATIVE-HTTP.md#conditional-requests)

Use a name like `Shop/Product` to group the files and generate the
`shop_products` table. Generation leaves the application's registries and entry
points unchanged. If an output file or a create migration for the table already
exists, the command refuses the bundle. `make:resource Product` alone still
creates a standalone presenter.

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

When `-m` and `-s` generate a table with a separate `name` field, the
seeder uses `firstOrCreate` on that name in the selected database session.
The example can be run repeatedly in the same workspace. Replace it with a
business key backed by a unique constraint before running concurrent seeds.
For custom tables, a key named `name`, or a standalone `make:seeder`, supply
the model and values yourself. Call the exported seeder explicitly in the
development seed transaction. Generating a file never changes the seed entrypoint.

For a working example run `bun strata make:model Product -mfsc --resource`.
The controller paginates products, accepts a validated `name` and returns
only the primary key and name. The server generates string keys. Review
those choices for your domain. Keep the primary key distinct from `name`.
Register the model and policy before exposing the actions.

For an existing authored model, generate an ordinary resource controller with
`bun strata make:controller ProductController --resource --model Product`.
The command resolves `Product` in `src/models/Product.ts`. Pass `Shop/Product`
for `src/models/Shop/Product.ts`, whose authored class can be exported as
`ShopProduct`, `Product`, or the default. The controller can live in its own
namespace. A model with a text field other than `name` can use `--field label`.
Allow the selected field in the model's mass-assignment settings. The command
reads the primary key from the model declaration. Numeric keys use the schema's
default and string keys use a server-generated UUID. For other declarations such
as a custom cast, supply `--key-type` if the command cannot determine the key
type. Review the generated validation and key creation against your schema.

Instantiate the controller once. `index` and `store` use the request's database
session, and a typed presenter selects the key and text field for single records
and paginated results. The controller file exports `SaveProductRequest` for the
`openApi: { body: SaveProductRequest }` option on `store` and `update` routes.
Register a policy for `index` and `store`. Bind authorized
records for `show`, `update` and `destroy` with `kernel.bindModel` for numeric keys
or `kernel.bindModelByKey` for string keys. For the generated row-only projection,
configure the view binding with `{ ...recordPolicy(policies, 'products', 'view'),
etag: true }`. API clients can then send the current tag as `If-Match` on writes.
If the presenter uses relationships, computed fields or other inputs, choose a
validator for the complete representation. In an RLS app, the controller uses the selected workspace's
database session and returns JSON with `Cache-Control: private, no-store`. The migration supplies
the tenant key from the database scope. [Conditional requests](NATIVE-HTTP.md#conditional-requests)

`make:controller ProductController --resource` without a model accepts a
collection adapter with `list`, `create` and `present` methods. Use that option
for a controller backed by an application service. Standalone generators leave
route registration to the application. `make:module` generates routes, policies
and a reusable resource presenter alongside its controller.

## Command reference

Prefix each example with `bun strata`. The application generators accept relative names and preserve an existing suffix such as `Seeder` in `ProductSeeder`.

| Example                                          | Location                     | How to use it                                                                                                                                                                                                               |
| ------------------------------------------------ | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `make:model Product`                             | `src/models`                 | Add the model to the application model list.                                                                                                                                                                                |
| `make:migration create_products`                 | `src/db/migrations`          | Define both directions and run migrations explicitly.                                                                                                                                                                       |
| `make:factory Product`                           | `src/db/factories`           | Use Product or ProductFactory. Create the model first and supply defaults and persistence.                                                                                                                                  |
| `make:seeder Product`                            | `src/db/seeders`             | Call `await ProductSeeder(selected)` inside the development seed transaction in `src/db/seed.ts`. The seed runs in the booted application, so every registered model is available. Use the session argument for all writes. |
| `make:observer Product`                          | `src/observers`              | Add `static $observers = [ProductObserver]` to the model. Include `ProductObserverService` in a provider's `services`.                                                                                                      |
| `make:controller Product`                        | `src/http/controllers`       | Bind actions to web or API routes. Use `--resource --model Product` for a model-backed resource controller.                                                                                                                 |
| `make:middleware Trace`                          | `src/http/middleware`        | Add `TraceMiddleware` to the desired middleware chain.                                                                                                                                                                      |
| `make:request StoreProduct`                      | `src/http/requests`          | Define the validation schema for the action.                                                                                                                                                                                |
| `make:rule Reference`                            | `src/rules`                  | Include `ReferenceRule` in the field's validation rules.                                                                                                                                                                    |
| `make:exception InvalidProduct`                  | `src/exceptions`             | Choose an HTTP status and client-safe message.                                                                                                                                                                              |
| `make:resource Product`                          | `src/http/resources`         | Return the selected response fields from your API.                                                                                                                                                                          |
| `make:policy Product`                            | `src/policies`               | Define and register the authorization policy.                                                                                                                                                                               |
| `make:view products/index`                       | `resources/js/Pages`         | Render a React page in an application with server views.                                                                                                                                                                    |
| `make:event OrderPlaced`                         | `src/events`                 | Call `await dispatchOrderPlaced(events, { id })` with the application dispatcher. The event is named `order.placed`.                                                                                                        |
| `make:listener SendReceipt --event=order.placed` | `src/listeners`              | For model events, use the table and action, for example `categories.created`. Add `--durable` to scaffold an outbox listener.                                                                                               |
| `make:mail Receipt`                              | `src/mail`                   | Customize the subject and Markdown, then pass `ReceiptMail(to, appName)` to your mail sender.                                                                                                                               |
| `make:notification Receipt`                      | `src/notifications`          | Deliver `new ReceiptNotification(subject, body)` using a configured mail channel.                                                                                                                                           |
| `make:job SendReceipt`                           | `src/jobs`                   | Implement SendReceiptJob.ts and start the worker for asynchronous delivery.                                                                                                                                                 |
| `make:provider Catalog`                          | `src/providers`              | Add `CatalogProvider` to the `providers` array in `defineApp`.                                                                                                                                                              |
| `make:command RefreshCatalog`                    | `src/cli/commands`           | Built-in command names are reserved. The generator checks the normalized name before writing the file. The starter discovers it automatically.                                                                              |
| `make:task RefreshCatalog`                       | `src/schedule`               | Call the exported registration function from `src/bootstrap/schedule.ts`.                                                                                                                                                   |
| `make:test ProductTest`                          | `tests/feature`              | Extend the generated HTTP assertion with the feature behavior. Use `--unit` for `tests/unit`.                                                                                                                               |
| `make:module Catalog`                            | Configured modules directory | Group the model, controller and routes by domain.                                                                                                                                                                           |

`make:command` checks the normalized command name against both built-ins and
the application registry, including module commands. For example, `QueueWork`
and `queue/work` both yield `queue-work`. Choose a unique name before retrying.
If command discovery fails, `help` prints the diagnostic and lists built-ins.
Other built-ins such as `migrate` and `start` skip command discovery.
Repair the registry before generating or invoking an application command.

Events, messages and observers can be generated without provisioning a mail service, connecting to Redis or changing the application configuration. Choose delivery channels and register dependencies when the feature needs them. Keep observer work safe for transaction rollback.

### Application commands

The starter discovers named default exports under `src/cli/commands`. Declare positional
arguments in order and mark optional ones with `optional: true`. Long options take
`type: "string"` for values or `type: "boolean"` for switches. Strata generates the
usage line from those declarations. Supply `usage` to customize that line.

```ts
import type { ApplicationCommand } from '@getstrata/cli';

export default {
	name: 'catalog:refresh',
	description: 'Refresh the catalog',
	arguments: [{ name: 'catalog', description: 'Catalog to refresh' }],
	options: { quiet: { type: 'boolean', description: 'Omit success output' } },
	async run({ withDatabase, args, options }) {
		await withDatabase(async (database) => {
			await database.execute({ text: 'SELECT 1', params: [] });
		});

		if (!options.quiet) {
			console.log(`Refreshed ${args.catalog}`);
		}
	},
} satisfies ApplicationCommand & { name: string };
```

Run `bun strata catalog:refresh --help` to inspect the contract. Help imports command
declarations without booting the app. A successful parse boots once with migrations
disabled and disposes resources whether the command succeeds or fails. Keep module
imports free of startup side effects. Built-in names are reserved and duplicate
application commands report the conflicting owners.

A command with a PostgreSQL RLS scaffold uses the supplied workspace ID to enter a
tenant-scoped transaction. Use `await withWorkspace(args["workspace-id"], work)`
in a command. The CLI checks the positive decimal ID, enters the workspace
and passes its transaction to `work`. Use `withDatabase(work)` for application
work outside a tenant. The CLI owns startup and cleanup in both cases.

### Durable listeners

Use `make:event OrderPlaced` and
`make:listener SendReceipt --event=order.placed --durable` to generate a shared
payload guard and a listener factory under `src/outbox/listeners`. Register
`createListener(async ({ id }, { database, signal }, event) => { … })` in
`src/outbox/registry.ts` or the module's `durableListeners`. Supply the business
effect when you register. Use the delivery's database for workspace queries,
pass the signal to cancellable work, and use `event.id` to deduplicate retries.
An unlinked event has an unknown payload, so validate it inside the handler.
Publish through the application's outbox in your business
transaction using `await publishOrderPlaced(services.outbox, transaction, { id })`
and run `bun strata outbox:work`. The generated helper and listener share the
event's payload type and name. Delivery can be retried, so side
effects must be idempotent.

## Module tables

In a non-tenanted app, `bun strata make:module BlogPost` uses the same `blog_posts`
table as `make:model BlogPost`. Collection routes and abilities use `blog-posts`.
It also writes `<timestamp>_create_blog_posts.ts`, which creates the table with an `id`
primary key and a `name` column through the schema builder, in the same template as
`make:model -m`; its rollback refuses while the table holds rows. Review it before running
`bun strata migrate`. In an RLS app, the same command generates a migration for
`module_blog_post`. The command reads the tenancy setting in `src/config/app.ts`.
Use `--rls` to require RLS configuration explicitly or `--with-web` to add
browser routes and views in a React app. The singular `module_` prefix is
reserved for these per-module RLS tables: `make:model` (derived names and `--table`),
`make:module` in a non-RLS app and `make:migration create_module_…` refuse a table that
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
	policies: { products: new ProductPolicy() },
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

   In an RLS app, the module grants those abilities to workspace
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
   `abilities.workspace.admin` or `abilities.workspace.owner` instead. If you bring a
   module from a non-tenanted app, move its abilities when adapting it for RLS.
   In an application without `workspaceGrants`, `admin` abilities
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

## Generated resource controllers

The generated route calls `resourceController` from `@getstrata/core/http/resources`
with the controller, `requests: {store: StoreProductRequest, update: UpdateProductRequest}`
and one `resource` presenter. It produces `controller` and `actions` for
`kernel.resource`. The kernel still owns model binding, authorization, tenant scope
and write preconditions, and derives each action's token ability from the policy name.

Return the scoped query from `index`, the model from `show`, `store` and `update`,
and await deletion in `destroy`. Store and update receive validated values first.
The adapter paginates, applies the presenter, returns 201 on creation and 204
on deletion, and sets private cache headers. The same declarations drive OpenAPI.
Use a field's `when(record)` predicate to omit it from the JSON unless the predicate
returns true. Its reader is skipped and its property is optional in the schema.
For other response formats use the explicit controller API.
