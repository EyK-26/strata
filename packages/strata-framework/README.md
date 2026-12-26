# @getstrata/framework

What an application imports from [Strata](https://github.com/EyK-26/strata/blob/main/README.md), a Laravel-inspired framework on Bun. Requires Bun >=1.5.0.

An application depends on this package alone, which also installs the `strata` command line:

```bash
bun add @getstrata/framework
```

```typescript
import { defineApplication } from '@getstrata/framework/application';

export default defineApplication({ name: 'shop' });
```

There is no root export. Import from the path of the subsystem: `application`, `auth`, `config`,
`database`, `errors`, `http`, `listeners`, `logging`, `mail`, `migrations`, `model`, `queue`,
`react`, `routes`, `schedule`, `services`, `storage`, `testing` or `validation`.

The route names of an application are typed by augmenting `RouteRegistry` of
`@getstrata/framework/routes`.

## Command line

Run commands from the application directory:

```bash
bun strata list
bun strata help make:model
bun strata dev
bun strata migrate
bun strata make:model Task
bun strata make:controller Task
bun strata make:request StoreTask
bun strata make:migration create_tasks
```

Add `--verbose` to any command to print the full error, with its causes and stack, when it fails. Generated apps also supply scripts such as `bun run dev` and `bun run db:migrate`. The binary is installed locally; use these scripts or `bun strata` inside the app.

Before a release, `APP_ENV=production bun strata secrets:check` applies the production settings and secrets rules to the deployment environment, with the settings of the application's definition, without booting the application. In a fresh clone, `bun strata env:init` creates `.env` from `.env.example` with new local secrets; on later runs it adds only the keys `.env` lacks and never changes existing ones. Generated files are formatted with the application's `bun fmt` settings.

Scaffolding creates model classes in `src/models`, controllers in `src/http/controllers`, and requests in `src/http/requests`. Boot registers the models of `src/models`; declare controller actions in `src/routes/web.ts` or `src/routes/api.ts`. Migrations remain explicit. Use `bun strata make:model --help` for table and primary-key options.

`make:model`, `make:resource --crud`, `make:module` and `make:migration` accept
`--fields="name:string,price:decimal,shop:belongsTo"`, and `make:model --from-table products`
writes the model of an existing table. See
[the field grammar](https://github.com/EyK-26/strata/blob/main/docs/GENERATORS.md#declare-the-fields).

Use `bun strata make:model Product -mfsc` for a model with a migration, factory, seeder and controller. Add `--resource` for resource actions. Run `bun strata make:test ProductTest --unit` for a unit test. The [generator guide](https://github.com/EyK-26/strata/blob/main/docs/GENERATORS.md) lists all commands, registration steps and output paths.

For a complete feature, use `bun strata make:model Product -a` or `bun strata make:resource Product --crud`. The module registers its model, policy and routes on boot. Run `bun strata migrate`, then `bun strata test Product`.

- `bun strata test [filter...]` delegates to Bun, with `-t`, `--watch`, `--bail[=n]`, `--coverage` and `--failed` (the files that failed last time). `--database` validates isolated `TEST_*` settings before launch. The child still inherits the original environment, including `DATABASE_URL`. Select the disposable database through `testEnvironment` as the generated tests do. Apply test migrations separately with `bun strata migrate --test`.
- `bun strata db:seed` runs the default export of `src/db/seed.ts`. `bun strata db:seed Catalog` runs `src/db/seeders/CatalogSeeder.ts` alone. In RLS apps the seed runs inside workspace 1; `--tenant 42` selects another.
- `bun strata tinker` runs TypeScript in the booted application, with every registered model in scope: `await Product.query().count()`. It reads a prompt, piped input or `--execute "<code>"`; `help()` lists the names in scope. See [Run code with tinker](https://github.com/EyK-26/strata/blob/main/docs/BUILDING-APPS.md#run-code-with-tinker). These three commands refuse production environments.
- `bun strata down --retry 60` atomically creates `.strata/maintenance.json` on this host. `bun strata up` removes it. Repeating `down` keeps the first retry interval. Run on each instance or share the directory. The HTTP server of an application loads the marker on boot and polls once per second. Liveness remains available.

### Inspect an application

`bun strata about` reports Bun and Strata versions, frontend, tenancy, drivers and registration counts. `bun strata config:show` prints only non-sensitive settings. These commands and the following inventories use the compiled application declarations without starting a server, connecting to services or invoking handlers. `route:list` prints each route's method, path, name, action and who may call it. `route:show` adds the declaring file, the input and output fields, the throttle and the middleware of one named route.

```bash
bun strata route:list --path=admin --name=users --json
bun strata route:show projects.show
bun strata model:show Product
bun strata model:check
bun strata model:sync Product --dry-run
bun strata policy:list
bun strata event:list
```

`bun strata doctor` adds live database, Redis and schema checks, migration status, model table readability, storage, queue and failed-job table checks. It fails exactly for what the server's `/ready` fails for (database, Redis, schema) and for a missing database grant the application needs, such as reading a model's table. Everything else is at most a warning, with exit code 0. Each check prints the reason and how to fix it when not `ok`, failures first. `--json` prints `ready`, `checks` (`name`, `status` of `ok`, `warning` or `failed`, `readiness` for those `/ready` covers, and `reason` and `fix` when not `ok`) and the queue counts. It applies the boot environment's secrets and mail configuration checks without sending mail. It probes storage with a read only when files are not workspace-scoped. Production secret validation requires the actual deployment environment.

`bun strata db:show` lists public tables readable by the runtime role. `bun strata db:table products` adds column metadata, indexes and constraints. `db:show`, `db:table`, `model:show`, `model:check` and `doctor` print for people, and JSON with `--json`. Neither command reads application records. `bun strata queue:monitor --max 100` shows shared Redis Streams counts per priority, plus the failed-job count. It exits unsuccessfully when unfinished jobs across priorities exceed 100. Omit `--max` to inspect without a threshold.

A controller is constructed once with the application's services and each action receives the request context. `make:resource Product --crud` adds one `resource(...)` declaration to `src/routes/api.ts`.

`strata dev` keeps Bun's import-graph watch mode and also checks for file additions/removals in `src/jobs`, `src/listeners`, `src/modules` (or the configured `modulesDirectory`) and `src/db/migrations`. Discovery checks use one joined task, scan filenames only, and do not follow directory symlinks. A discovery change stops and drains the current server before starting its replacement, including when a discovery directory is created after launch. SIGINT/SIGTERM still stop the current child and close discovery monitoring.

With `typescript` installed and a `tsconfig.json`, `strata dev` also runs `tsc --noEmit --watch` beside the server, from the moment the server listens (or has failed to start, and after 10 seconds for an entry that does not use `serveApplication`), and prints one `file:line: message` per type error, or `no type errors`. It never stops or restarts the server, and `--no-typecheck` turns it off.

Migrations remain explicit: `strata dev --migrate` runs them once before the initial launch. Discovery restarts never re-run migrations; after adding one, run `strata migrate` yourself. `strata migrate` prints each migration as it starts, followed by the applied count or `No pending migrations.` on success. An application whose own `migrate` returns no count keeps the generic success message.

`make:factory ModelName` generates a typed definition callback and accepts optional persistence from the active invocation. Supply the record's default attributes in that callback, then use factory states/overrides for variations. The scaffold does not guess arbitrary required model attributes or open a global database connection.

Run `bun strata openapi:generate` to write `docs/openapi.json` and `bun strata openapi:check` to check it for drift. Add `--sdk` to generate or check `sdk/typescript/client.ts` in the same command. OpenAPI inspection uses the app's enabled routes and can run without PostgreSQL or Redis. [Building apps](https://github.com/EyK-26/strata/blob/main/docs/BUILDING-APPS.md#generate-the-typescript-sdk)

The CLI reads the application that `src/app.ts` exports by default. `strata` runs the commands of `src/commands`. Use `make:command` to scaffold its name, usage, arguments, options and handler. The CLI boots the app for the handler and disposes it when the command settles. Built-in names are reserved. `queue:work` and `outbox:work` run separately from HTTP. In production, apply migrations explicitly before starting the application.

To create a whole application, use `bunx create-strata my-app`.

See the [project README](https://github.com/EyK-26/strata/blob/main/README.md), [starter guide](https://github.com/EyK-26/strata/blob/main/docs/STARTER.md), [queue guide](https://github.com/EyK-26/strata/blob/main/docs/QUEUES.md), [initial-admin provisioning](https://github.com/EyK-26/strata/blob/main/docs/INITIAL-ADMIN.md), and [production guide](https://github.com/EyK-26/strata/blob/main/docs/PRODUCTION.md).

`strata dev` restarts after edits to application files. A temporary boot failure is printed
and the development process waits for the next edit to retry.
