# @getstrata/cli

The application-local `strata` command for [Strata](https://github.com/EyK-26/strata/blob/main/README.md): development servers, migrations, scaffolding, workers, OpenAPI, and scheduling. Requires Bun >=1.4.4; tested on Bun 1.4.4.

Generated applications include the CLI. To install it in an existing Strata app:

```bash
bun add @getstrata/cli
```

Run commands from the application directory:

```bash
bun strata help
bun strata dev
bun strata migrate
bun strata make:model Task
bun strata make:controller Task
bun strata make:request StoreTask
bun strata make:migration create_tasks
```

Generated apps also supply scripts such as `bun run dev` and `bun run db:migrate`. The binary is installed locally; use these scripts or `bun strata` inside the app.

Scaffolding creates model classes in `src/models`, controllers in `src/http/controllers`, and requests in `src/http/requests`. Add the model to `src/models/register.ts` and register controller actions in `src/routes/web.ts` or `src/routes/api.ts`. Migrations remain explicit. Use `bun strata make:model --help` for table and primary-key options.

Controller actions are readonly arrow fields, so detached handlers retain their receiver. Inject dependencies through the constructor and declare request parameters only when used. Construct controllers that retain request-scoped dependencies inside the current route invocation.

`strata.config.ts` selects application, server, schedule, migration, and custom-command entry points. Custom commands come from `src/cli/register.ts`. `queue:work` and `outbox:work` run separately from HTTP. In production, apply migrations explicitly before starting the application.

To create a whole application, use `bunx create-strata my-app`.

See the [project README](https://github.com/EyK-26/strata/blob/main/README.md), [starter guide](https://github.com/EyK-26/strata/blob/main/docs/STARTER.md), [queue guide](https://github.com/EyK-26/strata/blob/main/docs/QUEUES.md), [initial-admin provisioning](https://github.com/EyK-26/strata/blob/main/docs/INITIAL-ADMIN.md), and [production guide](https://github.com/EyK-26/strata/blob/main/docs/PRODUCTION.md).
