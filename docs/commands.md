# Commands

`strata` is installed in your application. Run `bun strata <command>` from its folder.

```sh
bun strata list
bun strata help make:resource
```

`list make` shows one group, `--json` prints for tools, and `--verbose` shows the full error of a
failed command.

## Make files

Files are never overwritten, and migrations are never applied for you.

If `src/models/Product.ts` exists, `make:resource Product --crud` reads it and leaves it as it is,
and writes no model and no migration. Its table must be migrated, and `--fields` is refused. The
response shows every column except those in `$hidden` (or those outside `$visible`): hide a column
first, or review the presenter.

| Command                                                                         | Writes                                                                          |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `make:resource Product --crud`                                                  | Model, migration, requests, policy, presenter, controller, test and routes.     |
| `make:resource Product --crud --web`                                            | The same, plus pages and web routes.                                            |
| `make:model Product -a`                                                         | The `--crud` bundle. `-m` adds only a migration, `-f` a factory, `-s` a seeder. |
| `make:module Billing`                                                           | A [module](application.md#modules) with no routes yet.                          |
| `make:controller`                                                               | An empty class; with `--resource`, empty actions.                               |
| `make:request`, `make:rule`, `make:policy`, `make:middleware`, `make:exception` | One class.                                                                      |
| `make:migration`                                                                | A timestamped migration.                                                        |
| `make:factory`, `make:seeder`, `make:observer`, `make:resource`                 | Data and output helpers.                                                        |
| `make:job`, `make:event`, `make:listener`, `make:task`                          | Background work.                                                                |
| `make:mail`, `make:notification`                                                | Messages.                                                                       |
| `make:view orders/index`                                                        | A React page.                                                                   |
| `make:language de`                                                              | A [language](language.md) file.                                                 |
| `make:command`, `make:provider`                                                 | A command, a service.                                                           |
| `make:test ProductTest`                                                         | A feature test; `--unit` for `tests/unit`.                                      |

A name such as `Shop/Product` groups the files. `--parent=Product` nests a resource.

`--allow` on `make:resource` chooses who the policy lets act: `admins` (the
default), `users` (every signed-in user; with workspaces every member) or `owner` (each user their
own records; needs `user:belongsTo:User` in `--fields`).

## Declare the fields

`--fields` on `make:model`, `make:resource --crud` and `make:migration` writes the
columns, the validation and the output in one go:

```sh
bun strata make:model Product -a --fields="name:string,price:decimal,active:boolean,sku:string:unique"
```

Each item is `name:type[?][=default][:unique|:index]` or `relation:belongsTo[:Model][?]`. `?`
means nullable.

| Types                                 | Notes                                       |
| ------------------------------------- | ------------------------------------------- |
| `string` (255), `text`, `uuid`        |                                             |
| `integer`, `float`                    |                                             |
| `bigint`, `decimal`, `decimal(10,2)`  | Strings in your code, to keep digits.       |
| `boolean`, `enum(draft,published)`    |                                             |
| `date`, `timestamp`, `json`, `binary` | `binary` must be nullable.                  |
| `encrypted`                           | A string [stored encrypted](encryption.md). |

`shop:belongsTo` adds `shop_id` and a relation to `Shop`; make `Shop` first. `user:belongsTo` is
the owner: the signed-in user is stored, and no request can set it.

With `--fields`, the migration name says what to do: `create_products`, `add_stock_to_products`,
`remove_stock_from_products`. A required column cannot be added to a table with rows: give it a
default or `?`.

`make:model Product --from-table products` writes a model for an existing table. After a migration,
`bun strata model:sync Product` updates the model's fields and prints the lines that expose a new
column, and `model:check` reports differences; see [models](models.md).

## Install a capability

`bun strata install` lists the capabilities and which are on. `bun strata install passkeys` (or
`github`, `oidc`, `saml`, `scim`, `api-tokens`, `billing`, `webhooks`) adds the package, settings,
flag and migration, and prints what is left. `metrics` can only be chosen with
`create-strata --metrics`: `strata install` cannot add it.

## Run code

`bun strata tinker` runs TypeScript in the booted application, with your models in scope:

```sh
bun strata tinker --execute 'await User.query().count()'
echo 'await User.query().count()' | bun strata tinker
```

`help()` lists the names. `withWorkspace(1, () => ...)` enters a workspace. It runs only in
development and test.

`bun strata run scripts/backfill.ts --limit 10` runs a file in the application.

## Your own commands

A file in `src/commands` exports a command. `bun strata make:command RefreshCatalog` writes one named `refresh-catalog`.

```ts
// src/commands/count-products.ts
import type { NamedCommand } from '@getstrata/framework/application';

export default {
	name: 'catalog:count',
	description: 'Count products',
	options: { quiet: { type: 'boolean', description: 'Print only the number' } },
	examples: ['bun strata catalog:count --quiet'],
	async run({ withDatabase, options }) {
		await withDatabase(async (database) => {
			const [row] = await database.execute<{ n: number }>({
				text: 'SELECT count(*)::int AS n FROM products',
				params: [],
			});
			console.log(options.quiet ? String(row?.n) : `${row?.n} products`);
		});
	},
} satisfies NamedCommand;
```

| Field                 | Meaning                                                              |
| --------------------- | -------------------------------------------------------------------- |
| `name`, `description` | Required. Built-in names are reserved.                               |
| `arguments`           | In order, each with `description`, and `optional: true` if so.       |
| `options`             | `type: 'string'` or `'boolean'`, `short`, `value`, `default`.        |
| `run`                 | Gets `args`, `options`, `withDatabase`, `withWorkspace`, `services`. |

`withDatabase(work)` and `withWorkspace(id, work)` pass `work` the database and an `accounts`
helper that creates accounts once per email.

## Package scripts

| Script                                     | Runs                                                   |
| ------------------------------------------ | ------------------------------------------------------ |
| `bun run dev`                              | The server, restarting on changes, with type checking. |
| `bun run start`                            | The server.                                            |
| `bun run db:migrate`                       | Pending migrations.                                    |
| `bun run db:seed`                          | Demo data, in development and test only.               |
| `bun run db:fresh`                         | Empties the database and migrates. Destructive.        |
| `bun run db:migrate:test`, `db:fresh:test` | The same on the test database.                         |
| `bun run check`                            | Type check.                                            |
| `bun run format`                           | Format.                                                |

## Typed API client

`bun strata openapi:generate --sdk` writes `docs/openapi.json` and `sdk/typescript/client.ts`;
`openapi:check --sdk` fails when they are stale. Neither needs a database. The client has no
dependencies:

```ts fragment
const api = createClient({ baseUrl: 'https://app.example', token: () => token });
const created = await api.products.create({ name: 'Lamp', price: '19.90' });
if (!created.ok && created.status === 422) console.log(created.errors.name);
```

Pass `csrf: true` instead of `token` in a browser with cookies.

## When something fails

| Message                                   | What to do                                                     |
| ----------------------------------------- | -------------------------------------------------------------- |
| Unknown command                           | `bun strata list`. Your own command must be in `src/commands`. |
| A generator refuses because a file exists | Delete it or use another name.                                 |
| `list` prints a discovery error           | Fix the file it names.                                         |
| `relation ... does not exist`             | Run `bun run db:migrate`.                                      |
