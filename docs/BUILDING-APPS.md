# Building your own app

Strata gives Bun and TypeScript applications a familiar model, controller, request
and policy workflow. Start with `create-strata`, then edit application code in your
own project. Models describe attributes; migrations describe the database schema.

## Where to make a change

Start with the [generator guide](GENERATORS.md). For a resource with a model,
factory, seeder, migration and controller, run
`bun strata make:model Product -a`, adding
[`--fields`](GENERATORS.md#declare-the-fields) to declare its columns. Review the generated validation,
response fields, migration and access policies before exposing the routes.

| Task                   | Application code                                                                                       | When to extend the framework                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Start the app          | `src/bootstrap/createApp.ts` binds modules, policies and models once                                   | Register a provider for shared services with a lifetime                   |
| Configure the app      | Choose the frontend and tenancy in `src/config/app.ts`. Put deployment values in the environment       | Supply an explicit environment for each boot                              |
| Choose credentials     | `src/config/auth.ts` lists guards with `defineAuth`. The API guard accepts opaque tokens               | Use the installer for capability changes that also need schema and routes |
| Load related data      | Define model fields and relationships in `src/models`                                                  | Share a typed query function across actions                               |
| Handle requests        | Inject the ports a controller needs and use a form request for input                                   | Share middleware across routes with the same requirements                 |
| Register endpoints     | Edit `src/routes/api.ts` or `src/routes/web.ts`. React mounts browser routes                           | Use a module for independently registered routes and providers            |
| Authorize an operation | Bind a resource policy in `src/policies/register.ts`                                                   | Separate tenant membership from platform privileges                       |
| Evolve data            | Pair a migration with factory fixtures                                                                 | Add an application health check for additional readiness criteria         |
| Run background work    | Use an event for a fact and a job for work. Register durable listeners in `src/outbox/registry.ts`     | Use the transactional outbox when delivery must survive a restart         |
| Test HTTP              | Give `tests/http.test.ts` a migrated `TEST_DATABASE_URL` and, with RLS, `TEST_OPERATIONS_DATABASE_URL` | Pass a custom start function to `createTestApp` for alternate providers   |

For library authors, the [API reference](API-REFERENCE.md) lists package entry
points. Prefer the narrow imports shown in generated files. For example, an
application model only needs `@getstrata/core/database/model`.

## Scaffold

```bash
bunx create-strata my-app
cd my-app
bun install
bun run db:migrate
bun run dev
```

Review the private `.env` created by the CLI before migrating; do not overwrite
its generated secrets with the example file. The generated
README covers Docker services and how to run your app.
Migrations do not create demo accounts; `bun run db:seed:demo` is an explicit local
option. For a production administrator, use [initial-admin provisioning](INITIAL-ADMIN.md).
The CLI is installed in the app: run package scripts or `bun strata <command>`.
See [starter options](STARTER.md) for noninteractive generation and feature flags.

While `bun run dev` serves the app, it also runs the app's TypeScript compiler in
watch mode without emitting, because Bun runs TypeScript without checking it.
The compiler starts once the server listens or has failed to start (after 10
seconds for a server entry that does not use `serveApplication`), and ends with
`strata dev` however that ends. It
prints `file:line: message` for each error, or `no type errors` after a clean
pass. A type error never stops or restarts the server. This needs `typescript`
installed and a `tsconfig.json`; `bun strata dev --no-typecheck` turns it off.

For tests and programs that boot multiple application instances, pass an explicit
`environment` to `bootstrapApp`, `createApp`, or `createAppServer` returned by
`defineApp`. Strata copies it before startup, applies the app's defaults, and
validates the resulting configuration. When omitted, Strata uses `process.env`
as the input. For production and staging, supply `APP_DATABASE_URL` or
`DATABASE_URL` in the boot environment. These boots ignore database URLs in
`defineApp({ defaults })`. Supply `MIGRATION_DATABASE_URL` in the boot
environment if the app uses a separate migration connection.

`mode` selects what a boot starts and what it returns; each mode has its own result
type, and the shared fields (`application`, `invoke`, `queue`, `queueCapabilities`,
`outbox` and the rest) are on all of them:

| `mode`                             | Result type                   | Own fields                                                         |
| ---------------------------------- | ----------------------------- | ------------------------------------------------------------------ |
| `'command'` (default; `createApp`) | `CommandBootstrappedApp`      | `outboxOperations`; `operations` with an operations database (RLS) |
| `'http'` (`createAppServer`)       | `HttpBootstrappedApp`         | `server`, listening once the boot resolves                         |
| `'worker'` (`queue:work`)          | `WorkerBootstrappedApp`       | `worker`, acquired and not yet polling; needs `REDIS_URL`          |
| `'outbox-worker'` (`outbox:work`)  | `OutboxWorkerBootstrappedApp` | `outboxWorker`, acquired and not yet polling                       |

A literal `mode` gives the matching type. A `BootstrappedApp` from a mode chosen at run
time is their union: narrow it by `app.mode` to reach a mode's own fields.

By default, `defineApp` invalidates configured cache tags after a registered
model publishes a row effect. Bulk inserts, conditional updates
and deletes, pivot writes, raw SQL, table upserts and direct table
increments do not publish row effects. Set-based model writes reject when their
action requires a row effect. Automatic cache invalidation also handles bulk model writes. For raw writes, invalidate affected tenant tags after
commit or record an outbox event with the write. See the
[write contract](ORM-REFERENCE.md#write-contract). If
your application already owns cache invalidation, for example through a durable
outbox, set `automaticModelCacheInvalidation: false`. App-declared model listeners
and transactional effects still run.

The application cache is partitioned by the active tenant by default. Set
`tenantScopedCache: false` only when every cache key and tag is already
tenant-qualified. See [TENANCY.md](./TENANCY.md#tenant-scoped-cache).

Use `defineApp({ createContextProviders })` when routes or commands need
application-owned bindings. The factory receives the frozen environment for
that boot and returns `ServiceProvider` objects from `@getstrata/bootstrap/contracts`.
They register after the default, module and configured outbox bindings. Their
`boot` hooks finish before route assembly and transport startup. Use the
provider context's `onCleanup` to release resources on shutdown or failed startup.
Keep resource acquisition in lifecycle hooks.

Declare the services those bindings need in `providers`; their tokens resolve
from the context container, with initialization and cleanup owned by Strata. See
[application services](application-providers.md#application-services).

## Application settings

Declare an application setting in `src/config/settings.ts`:

```ts
import { defineEnvSchema } from '@getstrata/core/config/envSchema';

export const settings = defineEnvSchema({
	REPORT_PAGE_SIZE: { integer: true, minimum: 1, default: '50' },
	REPORT_FROM_ADDRESS: { required: true },
});
```

Pass `environmentSchema: settings` to the generated `defineApp`. In an
application factory that receives the boot's `environment`, read the typed
settings with `resolveEnv(settings, environment)` from the same package.
Record the new keys in `.env.example` and run `bun strata env:init` to add missing
local entries. `bun strata secrets:check` checks the same schema as boot.
Run it with your deployment environment to apply production validation.

## Find application code

```text
src/
  bootstrap/createApp.ts   Application definition and startup
  config/app.ts           Frontend, tenancy and feature configuration
  models/                 Model classes and register.ts
  http/controllers/       Named HTTP controllers
  http/requests/          Input validation
  policies/               Authorization rules
  routes/api.ts           JSON endpoints
  routes/web.ts           Browser endpoints
  db/migrations/          File-based schema changes
  jobs/                   Queue jobs
  listeners/              Event listeners
resources/js/Pages/       Server-rendered React pages
resources/js/Layouts/     Shared React layouts
```

Use optional domain modules when a larger application benefits from grouping.
A module (`AppModule`) carries what its domain needs, so adding one edits no central
file: `models` registers its models after the application's, `abilities` grants its
abilities to the `admin` and `member` roles and, in an RLS app with workspaces, to
workspace roles under `workspace`, `policies` registers its policies, and `providers`,
`routes` and `webRoutes` add its services and endpoints. A module also declares its
`jobs`, `listeners`, `durableListeners`, `commands` and `schedule` in its `index.ts`.
Import the feature's files there. Setup uses the same module order for every boot and
the CLI. Boot refuses a model or ability
that two modules, or a module and the application, both declare. `make:module` generates
a module that declares its model and abilities this way.
They are not required for ordinary CRUD features. Add a service for business work
that coordinates several operations. Simple queries can call the model directly.

## Add a feature

```bash
bun strata make:model Task -m
bun strata make:controller TaskController
bun strata make:request StoreTaskRequest
bun strata make:policy TaskPolicy
```

Choose one maker to create a table. `make:model Task -m` pairs the model with
its migration. Use `make:model Task` without `-m` if a migration already exists,
then align the model fields with that schema. For a schema change, run
`bun strata make:migration add_status_to_tasks` and implement both directions.
The makers check conventional numbered `create_<table>` migrations before
writing files. Review custom SQL and migrations with other names separately.

Standalone generators leave registration to the application. They never
overwrite existing files or apply migrations. `make:module Task` is an optional grouped scaffold.
Run `bun strata list` for the command list, grouped by namespace (`bun strata list make`
for one namespace, `--json` for tools), and `bun strata help <command>` or
`bun strata <command> --help` for one command's arguments, options and examples. Add `--verbose` to any command to print the
full error, with its causes and stack, when it fails.

In a PostgreSQL RLS app, `bun strata make:module Task` generates an API module
and a migration for a new `module_task` table. Use `--web` to add browser
routes and views in a React app. The command reads the tenancy setting in
`src/config/app.ts`. Pass `--rls` if you want to require that RLS is configured.
The singular `module_`
prefix is reserved for module RLS tables: the other generators refuse a table name
that starts with it, so ordinary and starter tables, which use plural snake case,
cannot collide with a module table. The module registers its model in its own
`models`. Review the migration and run your normal migration command. Use your
migration credentials for schema changes and the restricted runtime role for HTTP.
The migration creates the table and its RLS policy together
and fails if the table already exists. An ordinary rollback refuses to drop the
table while it contains data.

The API starts with a deny-by-default resource policy; define the app's policy. The module
grants members the `tasks:list`, `tasks:view`, `tasks:create`, `tasks:update` and
`tasks:delete` abilities, which API tokens need. The policy's
`viewAny(user)` decision authorizes the entire tenant-scoped list, while
`view(user, record)` governs the detail route. Add an explicit query constraint
if your app needs per-user filtering within a tenant. The handlers use the
request's tenant scope. The generated database column defaults ownership to the
workspace selected by the transaction. Add `--web` to include a React list
page when the application has views enabled. API paths follow `API_PREFIX`.

Edit `src/models/Task.ts`:

```ts
import { defineModel, field } from '@getstrata/core/database/model';

export class Task extends defineModel({
	table: 'tasks',
	fields: { id: field.number(), title: field.string() },
}) {
	static $fillable = ['title'] as const;
	static $timestamps = false;
}
```

Import `Task` in `src/models/register.ts` and add it to the existing
`modelDefinitions` array. Keep the other generated models. Strata derives the record type and table metadata from the class.

In the generated migration, keep its generated `name` and replace the callbacks:

```ts
up(schema) {
  schema.create("tasks", table => {
    table.id();
    table.string("title");
  });
},
down(schema) {
  schema.drop("tasks");
},
```

Run `bun run db:migrate`. For a tenant-owned feature, add its tenant column,
constraints and access rules before exposing endpoints; see [tenancy](TENANCY.md).

For an RLS controller, include `tenant_id` in the schema and model but leave it
out of `$fillable`. Save with `Task.create(values,
{ tenant_id: established.tenant.id })`, using `established` from the handler's
execution ports. The second argument is trusted assignment for guarded fields.

For related models, define methods on the model class and register both models.
If `Task` declares a `project_id` field, its `project()` method can return
`this.belongsTo(() => Project, 'project_id')`. On `Project`, `tasks()` can
return `this.hasMany(() => Task, 'project_id')`. Inside the request execution,
`await project.tasks().get()` loads the children. For a list of projects,
`Project.query().with('tasks')` eager loads the relation.

For method signatures, column builders and relationship keys, see the
[ORM reference](ORM-REFERENCE.md) and [public import catalog](API-REFERENCE.md).

## Constrain rows explicitly

For a task with a `tenant_id` field, include the authorized tenant in the
conditional update. Keep ownership columns out of the request payload.

```ts
const changed = await Task.where({ tenant_id: tenantId, id: taskId }).update({ title });
```

Use a typed query function for shared predicates. Apply ownership checks to
aggregates and related reads too. For a table query, `protectWhere()` preserves
the existing predicate in an outer AND group when later conditions use OR.

A previous qualified read does not constrain a later by-id update, model save,
atomic update, increment, delete or restore. Include authorization predicates in
the actual conditional write, or lock the qualified row and mutate it within the same
transaction. Use PostgreSQL RLS through the established tenant policy
when every database access must enforce row ownership. See [TENANCY.md](TENANCY.md).
Write serializers and hydration hooks do not replace these access controls.

## Validate input in a request

Edit `src/http/requests/StoreTaskRequest.ts`:

```ts
import { FormRequest } from '@getstrata/core/http/formRequest';
import { maxLength, required, stringRule } from '@getstrata/core/validation/rules';

export default class StoreTaskRequest extends FormRequest.rules({
	title: [required(), stringRule(), maxLength(120)],
}) {}
```

The request class derives its normalized output type and JSON request schema from
the field rules. Use `await new StoreTaskRequest().validate(request)` in a controller
and `ReturnType<StoreTaskRequest['validatePayload']>` when you need to name the
output type. The `openApi.body` route option uses the class's schema for OpenAPI and
SDK generation. Set `openApi.bodyRequired: false` when the handler accepts an
absent body. Use `openApi.requestBody` and declare the responses explicitly for a
custom decoder or a different media type.

The generated types describe canonical JSON input. Send JSON numbers and booleans
as numbers and booleans, and omit absent optional fields. Runtime rules also
accept supported form strings, apply defaults, trim strings, and strip undeclared
fields. Validation errors identify nested fields with dot-separated paths such
as `items.0.quantity`.

Custom callbacks and database rules can enforce constraints that JSON Schema
cannot describe, such as scoped uniqueness. A custom `FormRequest` can expose
its own static `schema` when its parser requires an explicit contract.

`FormRequest` reads JSON. Use `WebFormRequest` from
`@getstrata/core/http/webFormRequest` for HTML forms or JSON.
`WebFormRequest.rules(...)` takes the same rules and reads the shape of each form
field from them.

### HTML forms

- A field with `arrayRule()` receives every filled value as an array, including a
  single one. The input may be named `tags` or `tags[]`. Blank entries are dropped,
  and `required()` refuses an empty array.
- A field with `booleanRule()` follows checkbox rules: absent means `false`, `on`,
  `1` and `true` mean `true`, `0`, `false` and `off` mean `false`, and the last
  submitted value wins.
- Any other field receives its single value. Submitting it twice is a validation
  error for that field.
- A blank or whitespace-only input for a typed field, such as an email, enum or
  number, counts as not filled in. A blank `stringRule()` input stays an empty
  string.

```tsx
{/* archived: [optional(), booleanRule()] */}
<input type="hidden" name="archived" value="0" />
<input type="checkbox" name="archived" value="1" /> Archived

{/* tags: [optional(), arrayRule(stringRule())] */}
<select name="tags[]" multiple>
  <option value="urgent">Urgent</option>
  <option value="billing">Billing</option>
</select>
```

The hidden input is optional, since an unchecked box already means `false`.

A route's `input` answers an invalid post with the 422 error page. To show the form again,
leave `input` off a web route and validate in the handler:

```ts
async store({ request }: Context) {
	const values = Object.fromEntries(await request.clone().formData());

	try {
		await Task.create(await new StoreTaskForm().validate(request));

		return redirect('/tasks');
	} catch (error) {
		if (!(error instanceof ValidationError)) throw error;

		return view('tasks/create', { values, errors: error.details }, { status: 422 });
	}
}
```

`StoreTaskForm` extends `WebFormRequest.rules({ ... })`; `ValidationError` is from
`@getstrata/core/errors/http`.

A `WebFormRequest` subclass with its own `parse` method receives the last value of a
repeated field and no files. Pass `{ preserveRepeated: true }` to the constructor to
receive every field as an array, and check its length in `parse`. Validation does not
authorize a row or replace `$fillable`.

## Generate the TypeScript SDK

Run these commands from the application directory with the feature settings you deploy.
Commit `docs/openapi.json` and `sdk/typescript/client.ts`.

```bash
bun strata openapi:generate --sdk
bun strata openapi:check --sdk
```

The file has no dependencies and runs in browsers and Bun. Every operation returns a
typed result, so a non-2xx response is a value to check, not an exception. A call rejects
on network failures, aborts, redirects, invalid arguments, and with
`UnexpectedResponseError` (it carries the `response`) when a success is not what the API
document says: an undocumented status, or a documented JSON body that is not JSON.

```ts
import { createClient, type Project } from './sdk/typescript/client.ts';

const api = createClient({ baseUrl: 'https://app.example', token: () => currentToken });

const created = await api.projects.create({ name: 'Keyboard' });
if (created.ok) {
	created.data.id; // number
} else if (created.status === 422) {
	created.errors.name; // string[] | undefined
} else {
	created.status;
	created.error;
}

const page = await api.projects.list({ query: { page: 2, per_page: 20 } });
if (page.ok) {
	page.data; // Project[]
	page.meta.total;
}

const shown = await api.projects.show(7);
if (shown.ok) {
	const updated = await api.projects.update(7, { name: 'x' }, { ifMatch: shown.etag });
	// The update changed the record, so only the new ETag matches it.
	if (updated.ok) await api.projects.delete(7, { ifMatch: updated.etag });
}

const report = await api.request('/api/v1/reports/export'); // a plain fetch Response
```

**Names.**

- REST collections and members become `list`, `create`, `show`, `update` and `delete`
  under their resource, nested as in the path (`api.projects.tasks.list(projectId)`).
- A path that is neither is a function named by its last segment (`api.auth.login`,
  `api.health()`) when it has one GET or POST operation and nothing below it. Otherwise it
  is a namespace with a function per method (`api.auth.mfa.show`, `api.auth.mfa.create`).
- The configured API prefix, with its version, is left out, as is a leading `api`. Every
  other segment stays (`/api/v2/projects` beside an `/api/v1` prefix is `api.v2.projects`).
- `openApi.operationId` renames the function. A dotted id is the whole client path
  (`projects.show` is `api.projects.show`).
- Generation fails, naming the operations, when two get the same name or a segment has no
  letter or digit.

**Arguments.** Path parameters come first, then the body, then an options object with
`query`, `headers`, `signal`, `ifMatch` and `contentType`. Pass `ifMatch` wherever a route
documents `If-Match`.

**Results.** A success carries `data`, `status`, `etag` (when the response has one),
`headers` and `response`. A paginated response puts its items in `data` and its pagination
in `meta`. A failure carries `status`, `error` (the body's `error`, `detail` or `message`,
otherwise `HTTP <status>`), `body` and `headers`; a 422 also has
`errors: { [field]: string[] }`.

**Types.** Components, resources, request bodies and other responses are exported
(`Project`, `ProjectInput`, `AuthLoginInput`, `AuthMe`).

**Client options.** `baseUrl` (an `http` or `https` origin with an optional path, without a
username or password; the page's origin by default), `fetch`, `headers` and `credentials`.
`request()` takes a path that stays under `baseUrl`.

A client authenticates in one of two ways, and `createClient` refuses both at once:

- **Token mode.** `token` (a string or function) is sent as a bearer credential:
  `createClient({ baseUrl, token })`.
- **Cookie mode.** A browser app with cookie sessions sets `csrf: true`: the client fetches
  the CSRF token once, sends it on unsafe requests, and fetches it again when the server
  answers with `code: "csrf_token_mismatch"`. The CSRF endpoint refuses bearer credentials,
  so this mode takes no `token` and no `Authorization` entry in `headers`.

**Other bodies.** A multipart body is `FormData` or a flat object of strings and Blobs. An
`application/x-www-form-urlencoded` body is an object with scalar fields. When a route
accepts several media types, `contentType` selects one. A media type marked
`x-strata-raw-body: true` takes the `BodyInit` you encoded.

**Query parameters** may be scalars, arrays of scalars, or flat objects with scalar values,
serialized as their OpenAPI `style` and `explode` say. A call throws when two parameters
would use the same query key.

**Hand-written OpenAPI.** `$ref`s into `components` are followed. Generation fails, naming
the operation, on other query shapes, on a `$ref` it cannot resolve, on a `default` or
`4XX` response with a body, and on a component that only refers to itself.

## Declare routes and controllers

`src/routes/api.ts`, `src/routes/web.ts` and a module's `routes` and `webRoutes` are
`defineRoutes({...})` values. A key names its route (`api.tasks.show`, or `home` in `web.ts`;
in a module `billing.api.invoices.show`, or `api.tickets.show` where the key already names the
module `ticket`),
for `url()` and `route:show`. API paths are served under the configured prefix.

```ts
import { defineRoutes, get, group, resource } from '@getstrata/bootstrap/routes';

import { ReportController } from '../http/controllers/ReportController';
import { TaskController } from '../http/controllers/TaskController';
import StoreTaskRequest from '../http/requests/StoreTaskRequest';
import UpdateTaskRequest from '../http/requests/UpdateTaskRequest';
import { toTaskResource } from '../http/resources/TaskResource';
import { Task } from '../models/Task';

export default defineRoutes({
	tasks: resource('/tasks', TaskController, {
		model: Task,
		input: { store: StoreTaskRequest, update: UpdateTaskRequest },
		output: toTaskResource,
	}),
	reports: group(
		{ prefix: '/reports', auth: 'verified', ability: 'reports:read' },
		{ show: get('/:year', [ReportController, 'show']) },
	),
	version: get('/version', () => ({ version: 1 })),
});
```

A handler is a function or `[Controller, 'method']`. A controller is constructed once per
application with its services (`cache`, `events`, `logger`, `mail`, `storage`, `queue`,
`outbox`, `url`, `views`, `resolve(token)`). Each action receives the request context:
`request`, `params`, `input`, `query`, `record`, `parent`, `page`, `url`, `user`, `visitor`,
`tenant`, `database` and `authorize()`. Name what a method uses in its type.

```ts
import type { Context } from '@getstrata/bootstrap/routes';

export class TaskController {
	index({ page }: Context) {
		return Task.query().orderBy({ id: 'desc' }).paginate(page);
	}

	store({ input }: Context<{ input: typeof StoreTaskRequest }>) {
		return Task.create(input);
	}

	show({ record }: Context<{ record: Task }>) {
		return record;
	}

	update({ record, input }: Context<{ record: Task; input: typeof UpdateTaskRequest }>) {
		return record.update(input);
	}

	async destroy({ record }: Context<{ record: Task }>) {
		await record.delete();
	}
}
```

`input` validates the body before the handler, `output` serializes what it returns, and
`pagination: true` sends a page as `{ data, meta }`. A web route returns `view(name, data)`,
`redirect(path)` or a `Response`.

`resource` declares `index`, `store`, `show`, `update` and `destroy`, and `create` and `edit`
when the controller has them. `only`, `actions` (options per action) and `routes` (extra
routes naming controller methods) adjust it. Each action requires sign-in,
`auth: 'verified'` also a verified email, and its responses are `private, no-store`, except
a cached `index`, which is `private, must-revalidate`.

### Nested resources

`resource('/products/:product/reviews', ReviewController, { model: Review, parent: Product })`
finds the product, asks its policy `view`, and answers 404 when either fails. On a member route
the review must also belong to that product. **The collection is yours to scope**: `index` and
`store` receive `parent`, and without it they list every product's reviews and accept any
`product_id`.

```ts
index({ parent, page }: Context<{ parent: Product }>) {
	return Review.query().where({ product_id: parent.id }).paginate(page);
}

store({ parent, input }: Context<{ parent: Product; input: typeof StoreReviewRequest }>) {
	// From the URL, never from the input: keep `product_id` out of the request and `$fillable`.
	return Review.create(input, { product_id: parent.id });
}
```

`bun strata make:resource Review --crud --parent=Product` writes this.

### Resource abilities

On the API surface, each action requires a token ability named after the policy:
`tasks:list` (`index`), `tasks:view` (`show`), `tasks:create` (`create`, `store`),
`tasks:update` (`edit`, `update`) and `tasks:delete` (`destroy`). The ability only
limits bearer and API tokens; a session is limited by the policy alone, which
decides for every credential. Say who may be issued such tokens in the module:

```ts
import { resourceAbilities } from '@getstrata/core/http/resources';

export default {
	name: 'tasks',
	abilities: { member: resourceAbilities('tasks') },
} satisfies AppModule;
```

`abilities: 'work-items'` on a resource names the abilities differently. An
action's own `ability` replaces the derived one and is required of sessions too;
`tokenAbility` replaces it for tokens only. Both must be non-empty strings and also
work on any route. `route:list` shows them as `ability:` and `token-ability:`.

A token credential is an API token or any bearer credential, including a JWT. A route
with no ability and no `token: 'identity'` (any authenticated token) refuses every one
of them with 403, as do
`abilities: false` and web routes that declare none:

```ts
// Sessions only: API tokens and JWTs get 403, whatever abilities they hold.
resource('/payouts', PayoutController, { model: Payout, abilities: false });
```

| Action    | Route                                   | Policy decision      |
| --------- | --------------------------------------- | -------------------- |
| `index`   | `GET /tasks`                            | `viewAny(user)`      |
| `create`  | `GET /tasks/create`                     | `create(user)`       |
| `store`   | `POST /tasks`                           | `create(user)`       |
| `show`    | `GET /tasks/:id`                        | `view(user, task)`   |
| `edit`    | `GET /tasks/:id/edit`                   | `update(user, task)` |
| `update`  | `PUT /tasks/:id` and `PATCH /tasks/:id` | `update(user, task)` |
| `destroy` | `DELETE /tasks/:id`                     | `delete(user, task)` |

An extra action is a key under `routes`. It asks the policy method of that name and, of
API tokens, the ability `tasks:<key>`:

```ts
// src/routes/api.ts: POST /tasks/:id/archive
tasks: resource('/tasks', TaskController, {
	model: Task,
	input: { store: StoreTaskRequest, update: UpdateTaskRequest },
	output: toTaskResource,
	routes: { archive: post('/:id/archive', 'archive') },
}),

// The module: without a role holding the ability, the boot is refused.
abilities: { member: [...resourceAbilities('tasks'), 'tasks:archive'] },

// TaskPolicy
archive(user: AuthUser | null, task: Task) {
	return user !== null && task.get('owner_id') === user.id;
}

// TaskController: the record is sent through the resource's output.
archive({ record }: Context<{ record: Task }>) {
	return record.update({ title: `[archived] ${record.get('title')}` });
}
```

The boot refuses a route whose ability no role holds, naming the route and the ability. It
checks `defineAuth` applications without a `roleAbilities` or ability checker of their own,
and token abilities only where tokens are issued.

For each member route, Strata looks up the model through the request's database
session, then passes it to the policy and the controller. A missing or denied
record returns 404 by default. To expose denials as 403, set `conceal: false`
on the action. The declared primary key determines the lookup and its OpenAPI
type. A numeric key uses a positive integer. A string key accepts a nonempty
value. Use `key: 'slug'` to select a different declared column and enforce its
uniqueness in your resource's database scope. The path parameter remains `:id`.

Other routes take their own access options, and a `group` adds them to every route inside it.
Use `'guest'` for sign-in pages. For `'public-read'`, set `FEATURE_PUBLIC_READS=true` to admit
anonymous reads. Reserve `csrf: 'exempt'` for independently authenticated integrations such as
signed provider callbacks. A module's `order` controls its relative assembly order.

A route with a `model` and a `policy` (`{ resource: 'tasks', action: 'view' }`) binds the
record named by its one path parameter; `key` selects another column. `etag: true` sends the
row's validator and `requireIfMatch: true` demands it on writes: a stale or missing tag returns 412. See [conditional requests](NATIVE-HTTP.md#conditional-requests). `cache: { tags }` stores
a `GET` response per visitor and workspace until a write to a tagged model drops it, and
sends it `private, must-revalidate` with an `ETag`. A stored response is sent without running
the action, so declare `policy` on the route: `authorize()` inside a cached action throws.

Grant abilities such as `tasks:list` in the owning module's `abilities`, as the generators
do (`abilities: { member: resourceAbilities('tasks') }`), with or without RLS. To give an
ability to some workspace roles only, name it under `workspaceGrants` in `src/config/auth.ts`
instead. A bearer login also requests those names in `abilities`. Register `TaskPolicy` (from `make:policy`) under the `tasks` resource: until then,
every check denies. See [authentication and policies](AUTH.md).

To call a handler of a booted application's `routes`, use
`routeHandler(routes, '/x', 'GET')` from `@getstrata/bootstrap/testing`.
Use transactions for multi-write workflows. See [databases](DATABASE.md).

## Views and errors

In a React app, run `bun strata make:view tasks/index` to create
`resources/js/Pages/Tasks/Index.tsx`. Add a web route that returns the view.

```ts
return view('tasks/index', { tasks });
```

To check page names and props, give the renderer your page map once, where you
resolve it: `views.withPages<AppPages>()` with
`type AppPages = { 'tasks/index': { tasks: TaskRecord[] } }`. A typed renderer
rejects unlisted page names and wrong props, and makes props required when a page
has required fields; `namespace('tasks')` narrows it to the pages under `tasks/`.
The default renderer accepts any name with optional props. Types only; rendering
is unchanged.

Your page receives the controller data in its `data` prop. The shared layout also
receives the current user, flash messages and CSRF token. Use JSX expressions for
user-supplied values. The renderer discovers pages once when the app loads.
Restart the server after adding a new page.

Pages render to HTML on the server. Use native links, forms and CSS for browser
interaction. React event handlers and hooks such as `useState` do not run in the
browser unless you add your own client entry point and hydration. The starter
serves CSS and browser scripts under `/assets/`. The default CSP permits external
same-origin scripts and stylesheets, and a `<script nonce={data.cspNonce}>` or
`<style nonce={data.cspNonce}>` when `data.cspNonce` is narrowed to a string. JSX
`style={{ ... }}` attributes need an explicit CSP change. Prefer stylesheet classes.

Custom HTML renderers call `currentRequestMeta().resolveCspNonce?.()` while
rendering the request. The first call creates the nonce. Later calls and the response policy share it.
Never cache a nonce between requests. Generated views still receive `data.cspNonce`.
Ordinary JSON responses do not need a nonce.

The framework uses `errors/not-found` for 404, `errors/forbidden` for 403 and
`errors/error` for other statuses. The corresponding starter pages are under
`resources/js/Pages/Errors`. Each receives `status`, `title`, `message`, `errors`
and the shared layout data. A route that established a user's identity can use
that snapshot in its error layout. If a custom renderer fails, the framework logs
the rendering failure and supplies a built-in error page.

To supply the app's view provider directly, set `defineApp({ createViewProvider })`.
The factory receives the frozen environment for each boot and returns a
`ServiceProvider`, such as the result of `createViewProvider` from
`@getstrata/bootstrap/viewProvider`. It fills the default view provider's
registration slot, before module and context providers. When omitted, Strata
selects the default provider using the frontend mode and the `renderPage` option.

### The development error page

The server describes a failure in its response only when `APP_ENV` is `local` or
`development` and `NODE_ENV` is not `production`. Every other value, including
`test`, `dev` and unset, keeps the generic responses. It applies to a failure that
answers 5xx and was not thrown as an HTTP error: an `HttpError`, a validation or
authorization refusal or a missing record answers as it does everywhere.

A page request then gets the error's name and message, its causes, the method,
path, route pattern and request id, a hint for recognised database and Redis
failures, and the stack. Frames of your application show the source lines around
them, read only from source files inside the application root; dependency and
runtime frames are collapsed. A JSON request gets the usual body with a `debug`
member holding the name, message, causes, frames and hint, without source. SCIM
responses are unchanged. The page shows no environment values, headers, cookies,
query string or body. Messages, function names, hints and source lines are masked
as log messages are: credentials in a connection URL, `Bearer` and `Basic` values
and `password=`, `secret=`, `token=` and `api_key=` assignments become
`[redacted]`. Anything else in a message or an excerpt is shown as written. Status
codes and logs are the same in every environment.

In `local` and `development` the web server therefore listens on `127.0.0.1` only,
which `localhost` reaches too. Set `HOST=0.0.0.0` (or pass a `hostname` in the
server options) to open it to other machines, or to a container's published port.
Everyone who can reach it then reads error messages, stacks and the source of your
application around them, so do that only on a network you trust. Every other
environment listens as Bun does by default, on every interface, unless `HOST` says
otherwise. The start-up line prints the address that is bound.

Keep browser endpoints in `web.ts` behind the appropriate web/auth middleware.
Cookie forms need CSRF protection. JSON boundaries retain JSON error responses;
production errors must not expose secrets or stacks. Authenticated HTML and
responses that set cookies default to `Cache-Control: private, no-store`.
Account pages use the same policy for signed-out visitors. Explicit response
cache headers take precedence, and HTML varies on `Cookie` and `Authorization`.
See [native HTTP](NATIVE-HTTP.md) for body limits, WebSockets and streaming.

HTML forms support native GET and POST. Use a POST action for a browser write,
and register PUT, PATCH and DELETE for clients that can send those methods.
Render the same form with a 422, field errors and safe submitted values when
validation fails. Use `flashResponse` for a short message across a redirect.
Cookie authentication uses the session expiration policy, and account forms keep
passwords out of rendered values. The framework has no default method-override,
remember-me, or locale negotiation conventions. Form parsers expose
bracketed field names literally and preserve repeated values when configured.
Define the page links, localization and view authorization your application needs
in its controller. If an offset page is past `meta.last_page`, return 404 or
redirect to a valid page before rendering pagination controls.

A route path is exact, including its trailing slash. Link to the declared path
or declare your own redirect. Browser writes using secured model binding can
accept an ordinary form while API writes retain [conditional requests](NATIVE-HTTP.md#conditional-requests).
For session-based HTTP tests, call `client.withCsrf()` and post real fixture
credentials to `/login` with `client.postForm`. The client retains the session
cookie. `actingAs({ bearer })` accepts a real issued bearer credential.

## Background work and application lifetime

`dev` and `start` run HTTP. Run `bun run queue:work` separately for Redis jobs.

### Application events

Each application owns one in-process event bus. Declare a listener with
`defineEventListener` and publish through `CORE_EVENT_BUS_TOKEN` with
`await events.dispatch(event, payload)`. Dispatch captures
the current listeners and awaits each in registration order. A failure leaves
later listeners eligible and dispatch then rejects with `AggregateError`.
Its `errors` array contains handler failures in order. Retrying dispatch can
repeat the effects of listeners that already ran successfully.

Use a transactional model effect to reject a write before commit or
`transaction.afterCommit` to publish an in-process event after commit.

### Durable events

Publish durable outbox events in the same transaction as the business writes.
Register listeners before publishing and run `bun run outbox:work` separately.
Handlers must tolerate at-least-once delivery; use stable identities for deduplication.
A listener's `handle(event, { signal, database, services })` receives the application's
container read-only as `services`, the same one jobs receive as `context.services`: resolve
mail, cache, storage or the application's own tokens from it instead of reading
`process.env`. Resolve inside `handle`, which runs in the event's tenant context; database
work stays on `database`. See [application services in jobs](QUEUES.md#application-services-in-jobs).

A controller is constructed with the application's services, `services.outbox`
among them. A generated event includes a typed publisher. For example,
`bun strata make:event TaskCreated` provides `publishTaskCreated`. Call it
within the transaction that creates the task.

```ts
await publishTaskCreated(services.outbox, transaction, { id: task.id });
```

The transaction supplies tenant ownership. An explicit `tenantId` option on
`outbox.publish` asserts that it matches the transaction. Register a listener for
`tasks.created` and pass stable identifiers to the job it dispatches. Use
`CORE_MAIL_TOKEN` from `@getstrata/core/contracts/serviceTokens` to resolve the
application mail sender in a listener or job. See [testing](TESTING.md) to assert
that the committed event delivered its effects.

### Retrying failed jobs safely

Use `bun strata queue:failed` and `bun strata queue:retry`. Retry retains the failed
record until queue admission succeeds; a retry is not an exactly-once guarantee.
Messages a worker cannot read or trust are quarantined instead: review them with
`bun strata queue:quarantined` and delete them with `queue:forget-quarantined` or
`queue:flush-quarantined --force`. Messages set aside because failed-job storage was down
are recorded as failed jobs with `queue:recover-quarantined --force` once it is back. See
[queues](QUEUES.md) for worker settings and recovery.

Keep the application handle in custom entrypoints. Call
`await app.application.stop({ reason: "MANUAL" })` and inspect `result.successful`.
The owner stops admission, drains work and closes resources. Use declared providers
for shared services and startup work. Use `scope.acquire` for a handle owned by
one task and its children. The runtime allocates ownership groups when work
acquires a resource or creates a child. A request that does neither and has no
execution-scoped resource bindings needs no resource group. Cleanup waits for
joined children before releasing their parent's handles. See
[application ownership](APPLICATION-OWNERSHIP.md).

## Run code with tinker

`bun strata tinker` evaluates TypeScript in the booted application. Registered models are in scope
by class name, beside `app`, `models`, `withDatabase`, `withWorkspace` and `help()`:

```ts
await User.query().count();
await withWorkspace(1, () => Product.query().where({ id: 1 }).first());
```

`models` holds every registered model. A model whose name is already a global, such as `File`, is
reached only as `models.File`, and a bare `defineModel` is named after its table; `help()` lists
both. Nothing the session declares reaches the application's globals, and assigning an undeclared
name (`x = 5`) keeps it for the session only.

Each top-level statement runs in its own database scope. An expression is awaited and printed; a
declaration stays in scope and its value is left alone, so `const q = User.query()` runs no query.
`import` and `await import('./src/...')` resolve from the application root, and a statement may span
lines while it is incomplete. A line starting with `.`, an operator or `else` continues a pasted
statement. Input starting with `{` is an object when it reads as one (`{ a: 1 }`), and a block
otherwise (`{ const a = 1 }`). An RLS application reads and writes tenant rows only inside `withWorkspace(id, ...)`.
A failure prints the error and its causes and the session continues. Ctrl-C interrupts a running
statement or discards the current input; `.exit` or Ctrl-D leaves. An interrupted statement stops
waiting for a database connection, but a query the server is already running finishes there.

For scripts, pipe a program or pass `--execute`. The whole program is parsed before any of it runs,
function declarations are defined first, the other statements run in order, and the first failure
ends the command with a non-zero exit code:

```bash
echo 'await User.query().count()' | bun strata tinker
bun strata tinker --execute 'await User.query().count()'
```

tinker runs only in development and test environments.

## Read a failed command

When a command fails because of the database or Redis, it names the cause below its own message: a
missing privilege with the object and login, a schema behind the application, a rejected login or
an unreachable server. `--verbose` prints the error itself. `bun strata doctor` runs all checks at
once.

## Continue

Run `bun run check` and test authorized, denied and invalid requests. Discover
commands with `bun strata list`; application commands belong in `src/cli/register.ts`.
Configure entrypoints in `strata.config.ts`.

- [Databases](DATABASE.md): models, relationships, transactions and SQL limits.
- [Authentication](AUTH.md) and [tenancy](TENANCY.md): identity and data access.
- [Uploads and images](MEDIA.md) and [storage](STORAGE.md): streamed files and Bun transforms.

## Testing application requests

Use [the application testing helpers](TESTING.md) to boot your real composition and make
in-process requests with isolated cookie jars, explicit CSRF and real bearer credentials.
Generated React SSR and API presets include a small HTTP example. Supply a dedicated test
database explicitly and always await application shutdown.

## Conditional input and live validation

Import the following rules from `@getstrata/core/validation/rules`. Sibling checks use
the original, explicitly supplied values and strict equality. Pair a condition with a
type rule. `sometimes()` skips all checks and defaults only for an absent key.
`present()` requires any value but an absent one or `null`: `[]`, `""`, `0` and `false` pass,
which `required()` refuses as empty. It is the rule for a required JSON value.
`nullable()` keeps an explicit `null`, so an update can clear a column. `dateTimeRule()` accepts
an ISO 8601 date and time with a time zone, such as `2026-01-02T03:04:05Z`.
`decimal(2)` preserves two decimal places as a string. `multipleOf(0.05)` works on
decimal steps. `distinct('sku')` checks a scalar key across an array of objects.
Use `same`, `different`, `before` and `after` for confirmation and ISO dates.

`databaseRules(request)` on a form request returns rules that query, run after the others:
`exists(lookup)`, `unique(lookup)` and, in an application with workspace (RLS) tenancy,
`activeWorkspaceMember()` from `@getstrata/bootstrap/membershipService`. It accepts a value only
when it is the id of an account with an active membership of the current workspace. A suspended
member, an account of another workspace, no account and a malformed id all get the same message.
It checks membership, not whether the account can sign in: a deactivated account keeps its
memberships, so suspend the membership where that matters (see
[tenancy](TENANCY.md#authentication-before-tenant-resolution)). It locks no row, so a membership can end between the
check and the write. Generators add it for `users` references, and omit it with `--tenancy=none`.

Normalize inputs used by sibling checks in `prepareForValidation`. For example,
`enumRule` trims a string for its own output. Without preparation, `"business "`
would produce `"business"` but skip a strict `requiredIf('type', 'business')`
condition. Both the write and live validation routes must call `validate(request)`
to run the preparation hook. The lower-level `validatePayload` parser expects
an already prepared object.

```ts
class StoreOrder extends FormRequest.rules({
	type: [required(), enumRule(['business', 'person', 'internal'])],
	company: [requiredIf('type', 'business'), stringRule()],
	region: [requiredUnless('type', 'business'), stringRule()],
	vat: [requiredWith('company'), stringRule()],
	coupon: [prohibitedIf('type', 'internal'), stringRule()],
	price: [sometimes(), required(), decimal(2)],
}) {
	protected override prepareForValidation(payload: unknown) {
		if (
			!payload ||
			typeof payload !== 'object' ||
			Array.isArray(payload) ||
			!('type' in payload) ||
			typeof payload.type !== 'string'
		) {
			return payload;
		}

		return { ...payload, type: payload.type.trim() };
	}
}
```

For live feedback, mount `validationEndpoint(StoreOrder)` from
`@getstrata/core/http/formRequest` on a separate POST route with the same
authorization, request limits, CSRF and throttling as the write. A valid request
returns 204. Invalid input uses the usual 422 response. No write handler runs.
Both routes call `authorize`, `prepareForValidation(payload, request)`, the parser,
database checks and `afterValidation(values, request)` in order. Keep hooks
side-effect free. The actual write must still validate and enforce database constraints.

Use `createTranslator({ en, fr }, 'en')` with application-owned translation files
containing flat message dictionaries. Select a locale for each request and pass
`message(required(), translate(locale)('required', { field: 'name' }))` to the rule
set. The translator replaces `:field`, tries the region, language and fallback
catalogs in order and returns the key for an unknown message. Escape output in HTML.
For uploads, use `validateUploadFile` with a bounded policy, then
`transformImageContents` with the declared content type to decode and validate the
actual image before persisting its normalized bytes.

## Installing a package module

Import a trusted package's `AppModule` and pass `discovery: { packages: [billing] }`
to `defineApp`. This preserves local module discovery. With an explicit `modules`
manifest the packages follow that list. Modules share a priority order and duplicate
names fail before registration. A package can expose a typed options factory that
returns its module, including providers and policies. Strata never scans dependencies
or runs unlisted package initialization code on your behalf.

## Feature decisions

Use a typed rollout policy independent of access control.

```ts
import { defineFeatures } from '@getstrata/core/config/features';

const flags = defineFeatures<{ workspace: number }>()({
	newEditor: ({ workspace }) => workspace === 12,
});
const enabled = await flags.for({ workspace: 12 }).active('newEditor');
```

Create one scope with `flags.for(context)` per request. Concurrent checks share
one decision per key within that scope, including a failed decision. Use
`all('one', 'two')` to combine checks. Keep policy authorization separate.
