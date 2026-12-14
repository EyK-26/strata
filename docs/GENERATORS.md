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

| Example                                  | Location                     | How to use it                                                                                                                                 |
| ---------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `make:model Product`                     | `src/models`                 | Add the model to the application model list.                                                                                                  |
| `make:migration create_products`         | `src/db/migrations`          | Define both directions and run migrations explicitly.                                                                                         |
| `make:factory Product`                   | `src/db/factories`           | Create the model first. Supply defaults and invocation-owned persistence.                                                                     |
| `make:seeder Product`                    | `src/db/seeders`             | Call `await ProductSeeder(selected)` inside the development seed transaction in `src/db/migrate.ts`. Use the session argument for all writes. |
| `make:observer Product`                  | `src/observers`              | Add `static $observers = [ProductObserver]` to the model. Include `ProductObserverService` in a provider's `services`.                        |
| `make:controller Product`                | `src/http/controllers`       | Bind actions to web or API routes.                                                                                                            |
| `make:middleware Trace`                  | `src/http/middleware`        | Add `TraceMiddleware` to the desired middleware chain.                                                                                        |
| `make:request StoreProduct`              | `src/http/requests`          | Define the validation schema for the action.                                                                                                  |
| `make:rule Reference`                    | `src/rules`                  | Include `ReferenceRule` in the field's validation rules.                                                                                      |
| `make:exception InvalidProduct`          | `src/exceptions`             | Choose an HTTP status and client-safe message.                                                                                                |
| `make:resource Product`                  | `src/http/resources`         | Return the selected response fields from your API.                                                                                            |
| `make:policy Product`                    | `src/policies`               | Define and register the authorization policy.                                                                                                 |
| `make:view products/index`               | `resources/js/Pages`         | Render a React page in an application with server views.                                                                                      |
| `make:event OrderPlaced`                 | `src/events`                 | Call `await new OrderPlaced(id).dispatch(events)` with your application's dispatcher.                                                         |
| `make:listener SendReceipt order-placed` | `src/listeners`              | Handle that event's payload in the discovered listener.                                                                                       |
| `make:mail Receipt`                      | `src/mail`                   | Pass `ReceiptMail(to, subject, markdown)` to a configured mail sender.                                                                        |
| `make:notification Receipt`              | `src/notifications`          | Deliver `new ReceiptNotification(subject, body)` using a configured mail channel.                                                             |
| `make:job SendReceipt`                   | `src/jobs`                   | Implement the job and start the queue worker for asynchronous delivery.                                                                       |
| `make:provider Catalog`                  | `src/providers`              | Add `CatalogProvider` to the `providers` array in `defineApp`.                                                                                |
| `make:command RefreshCatalog`            | `src/cli/commands`           | Choose the command name in `src/cli/register.ts`.                                                                                             |
| `make:test ProductTest`                  | `tests/feature`              | Replace the pending test with a behavior assertion. Use `--unit` for `tests/unit`.                                                            |
| `make:module Catalog`                    | Configured modules directory | Group the model, controller and routes by domain.                                                                                             |

Events, messages and observers can be generated without provisioning a mail service, connecting to Redis or changing the application configuration. Choose delivery channels and register dependencies when the feature needs them. Keep observer work safe for transaction rollback.

To expose a custom CLI command, add a loader to the existing `commands` object in `src/cli/register.ts`.

```ts
"catalog:refresh": async () =>
  (await import("./commands/RefreshCatalogCommand.ts")).RefreshCatalogCommand,
```

Run it with `bun strata catalog:refresh`.
