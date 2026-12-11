# DX audit (area `dx`)

Method: built core/bootstrap/starter in a worktree, packed the four packages with `npm pack`, generated
the README app (`create-strata my-app --frontend server-htmx --database sqlite --auth cookie --no-docker --yes`)
in `/tmp/claude-0/s/584444167283/scratchpad/audit/dx/apps/my-app`, pointed its dependencies at the
tarballs and walked the getting-started path, then built the BUILDING-APPS "Task" feature exactly as
documented (model, migration, request, controller, routes), added a policy, job, listener and a test,
and ran `queue:work` against Redis. Copies used for error experiments: `apps/mistakes`, `apps/modtest`,
`apps/names`, `apps/noenv`, `apps/pg-app`, `apps/fresh`, `apps/def`.

Step timings (all fast): generate 0.05 s; `bun install` (local tarballs) 0.6 s; `db:migrate` 0.47 s;
`bun run check` 0.49 s (passes as generated); dev server ready 0.47 s; each `make:*` ~0.2 s;
`db:seed:demo` 0.5 s; 2 HTTP tests 1.0 s. The time went into dead ends, not tooling.

Answer to "one obvious path": no. Following BUILDING-APPS verbatim gives a POST endpoint that returns
403 for every user (DX-02); policies have no app-level registration point (DX-03); jobs cannot be
dispatched from a controller without resolving a container token (DX-11); there is no test helper or
test script (DX-10). Getting a working CRUD endpoint with auth, validation, a job, a listener and a test
took 12 files and about 20 concepts: defineModel/field/$fillable/$timestamps, model registration,
defineMigration + schema builder, FormRequest + validateObject + rules + casts, BusinessRouteHandler and
its ports, response helpers, AppRouteMap/ModuleRouteContext/composeRouteMaps, choosing among 26
`kernel.wrap*` variants, abilities vs policies vs global admin, service tokens (APPLICATION_QUEUE,
CORE_POLICY_REGISTRY_TOKEN), ServiceProvider/createContextProviders, Job + jobName + discovery,
QueueDispatcher, defineModelListener, execution envelopes (`invoke({kind, actor})`) for scripts, and
CSRF + Origin + cookie handling in tests. Four different controller styles are in use (DX-08).

---

### DX-01 `bunx strata` runs an unrelated npm package when the app CLI is not installed
- Severity: high   Category: security
- Evidence: 33 `bunx strata` instructions in README.md/docs (BUILDING-APPS.md x11, STARTER.md x6, DATABASE.md x3, ...), packages/strata-cli/README.md (x9), packages/create-strata/README.md; 11 in the generator, including packages/strata-starter/src/generate.ts:484 ("Run it directly with bunx strata <command>") and src/renderAgentInstructions.ts:50-51 (AGENTS.md, which coding agents execute).
- Proof: in a generated app before `bun install` (`apps/fresh`):
  ```
  $ bunx strata make:controller Task
  >> Strata web server version 0.20.1 running on node 22.23.5
  >> Listening on 0.0.0.0:1982, CTRL+C to stop
  $ npm view strata name version description
  name = 'strata'  version = '0.20.1'  description = 'A modular, streaming HTTP server'
  $ bun strata help          # same directory
  error: Script not found "strata"
  ```
  The same happens from any directory without `@getstrata/cli` (wrong folder, CI step before install, a monorepo root).
- Impact: following the docs downloads and executes third-party code, which binds a public port. Coding agents following AGENTS.md do the same.
- Simplest fix: replace every `bunx strata` with `bun strata` (or `bun run strata`), which only resolves the local bin and fails safely. Not breaking.
- Effort: S

### DX-02 The documented ability check denies every user; abilities cannot be configured
- Severity: high   Category: DX
- Evidence: docs/BUILDING-APPS.md:242 (`POST: context.kernel.wrapAbility('tasks:create', tasks.store)`) and :249 ("Configure the tasks:create ability", with no instructions); src/bootstrap/application.ts:372-389 (the ability lists are fixed to `ADMIN_ABILITIES`/`MEMBER_ABILITIES`, there is no `defineApp` option, and admin gets the list rather than `*`, unlike `resolveAbilitiesForRole`); packages/strata-starter/src/renderAuth.ts:263 (the cookie session's `mapUser` sets `role` but no `abilities`); src/core/auth/tokenAbilityChecker.ts:12 (`user.abilities ?? []`); docs/AUTH.md:81 (login tokens and JWTs are stored with `[]`); make:module routes use `wrapAbility` for every write.
- Proof (my-app after copying the docs code verbatim, and modtest with `make:module Project`):
  ```
  POST /api/v1/tasks  as demo@example.com   -> 403 {"error":"Missing ability: tasks:create"}
  POST /api/v1/tasks  as admin@example.test -> 403 {"error":"Missing ability: tasks:create"}
  POST /projects      as admin (make:module) -> 403 {"error":"Missing ability: projects:create"}
  ```
  It only worked after I hand-edited the generated `src/bootstrap/auth.ts` mapUser: `abilities: user.is_admin ? ["*"] : ["tasks:create"]` -> 201.
- Impact: every newcomer hits this on their first write endpoint. make:module API writes are unusable out of the box in every generated user-auth mode.
- Simplest fix: add `defineApp({ abilities: (user) => string[] })`, or a role-to-abilities map, that all guards (session, token, JWT) apply. Make admin `*` consistently. Generate the map in `src/config/abilities.ts` and document it in BUILDING-APPS. Breaking for apps that rely on implicit lists (none external yet).
- Effort: M

### DX-03 Application policies have no registration point; a missing policy is a silent 403
- Severity: high   Category: DX
- Evidence: src/bootstrap/application.ts:667-676 registers policies only from discovered `modules`; `AppDefinition` (application.ts:169-231) has no `policies`; packages/strata-cli/src/scaffold/makePolicy.ts:61 says "Register the policy in your application policy map" but no such map exists; docs/BUILDING-APPS.md:250 ("implement and register `TaskPolicy`") gives no instructions; src/core/auth/policy.ts:66-80 returns `false` for an unknown resource and logs nothing; `wrapPolicy(resource: string, ...)` is untyped (httpKernel.ts:602).
- Proof:
  ```
  route: kernel.wrapApi(kernel.wrapPolicy('task','create', tasks.store))
  POST /api/v1/tasks-policy -> 403 {"error":"Forbidden"}   (dev log: only "HTTP request completed" status 403)
  after adding to createApp.ts:
    createContextProviders: () => [{ name: "app.policies", boot({ container }) {
      container.resolve(CORE_POLICY_REGISTRY_TOKEN).register("task", new TaskPolicy()); } }]
  POST /api/v1/tasks-policy -> 201
  ```
- Impact: the documented authorization path needs an undocumented container recipe, and typos in resource names fail closed without a trace.
- Simplest fix: `defineApp({ policies: { task: new TaskPolicy() } })`, generated in `src/policies/register.ts` like models, and a typed policy map so `wrapPolicy('tsak', ...)` fails to compile. In development, log a warning for an unregistered resource. Not breaking.
- Effort: S-M

### DX-04 Every SQL error reads "Database operation failed."; the cause is dropped from logs
- Severity: high   Category: DX
- Evidence: src/core/database/errors.ts:25 (generic message); src/core/http/webErrorResponse.ts:71-80 `logServerError` logs only `message` and `stack`, never `cause` (used by both JSON and web, response.ts:39); the CLI prints `error.message` only (packages/strata-cli/src/runCli.ts:136).
- Proof (apps/mistakes, `where({ titel: 'x' })` in a route, APP_ENV=local):
  ```
  response: 500 {"error":"Database operation failed."}
  log: {"level":"error","message":"Unhandled request error","error":"Database operation failed.",
        "stack":"PersistenceError: Database operation failed.\n at mapDatabaseError (.../database/errors.js:128:30)\n at .../bindings.js:1913:40"}
  error.cause (only visible from a script): SQLiteError: no such column: tasks.titel
  ```
- Impact: in development every SQL mistake is opaque. In production, operators lose the driver error (constraint, deadlock, timeout) for every database failure, and the stack points into the framework rather than the call site.
- Simplest fix: log the `cause` chain (message, code, SQLSTATE) in `logServerError` always. Include it in the response body when `APP_DEBUG=true` outside production. Make the CLI print causes. Not breaking.
- Effort: S

### DX-05 Migrations are neither atomic nor locked: partial schemas, double-applied data migrations
- Severity: high   Category: bug
- Evidence: src/core/database/migrations/runner.ts:189-213 runs `migration.up(db)` and then `recordAppliedMigration` with no transaction; advisory locking is opt-in (runner.ts:216-229). The generated migrate calls `migrateDatabase(db, migrations)` without `advisoryLock` (packages/strata-starter/src/renderMigrations.ts:304), although docs/POSTGRES-PROVISIONING.md:38 shows `{ advisoryLock: true }`.
- Proof (apps/mistakes, SQLite):
  ```
  migration: schema.create("labels") then schema.table("taks", ...)
  $ bun strata migrate        -> "no such table: taks"; tables now include `labels` (left behind, migration not recorded)
  migration: await Bun.sleep(800); INSERT INTO labels ... ; two `strata migrate` started together:
  p1: Migration 20261211191655_seed_labels was applied but not recorded.
  p2: Migrations applied.
  labels rows: [{"name":"seeded"},{"name":"seeded"}]
  ```
  Combined with DX-12 (dev and start auto-migrate), two processes booting together race in the same way.
- Impact: a failed deploy migration leaves a half-applied schema that blocks the rerun. Parallel deploy jobs or replicas apply data migrations twice.
- Simplest fix: run each migration and its record insert in one transaction where the dialect supports transactional DDL (Postgres, SQLite). Make the lock the default (Postgres advisory lock; a lock row for SQLite/MySQL). Generate migrate.ts with the lock. Not breaking.
- Effort: M

### DX-06 A SQLite app given a Postgres DATABASE_URL silently writes to a file named after the URL
- Severity: high   Category: bug
- Evidence: src/bootstrap/databaseCommands.ts:33-47 treats any non-`sqlite:` URL as a file name when the generated driver is `sqlite`. `DB_CONNECTION` (written to `.env.example`) is not read by the generated `databaseOptions` (apps/noenv/src/bootstrap/database.ts:18-20). The env schema pattern (src/bootstrap/env.ts:17-20) is not applied to this path.
- Proof (apps/noenv, a generated SQLite app):
  ```
  $ DB_CONNECTION=postgres DATABASE_URL=postgres://postgres:pw@localhost:5999/nope bun strata migrate
  Migrations applied.
  $ find . -name 'nope*' -not -path './node_modules/*'
  ./postgres:/postgres:pw@localhost:5999/nope
  ```
  The server also boots and serves from that file.
- Impact: deploying a SQLite-generated app to a platform that supplies a Postgres `DATABASE_URL` stores data in an ephemeral file inside the container. Data is lost on redeploy and the database password ends up in a filesystem path. There is no error.
- Simplest fix: reject a URL whose scheme does not match the generated driver ("This app was generated for sqlite; DATABASE_URL is postgres://..."). Either honour `DB_CONNECTION` or remove it from `.env.example`. Not breaking.
- Effort: S

### DX-07 Postgres pool fixed at 5 connections; the DB_POOL_* settings are declared but ignored
- Severity: high   Category: performance
- Evidence: src/bootstrap/databaseCommands.ts:50-51 `Object.freeze({ driver: 'pgsql', url, max: 5 })`; src/bootstrap/env.ts:104-123 declares `DB_POOL_MAX` (default 10), `DB_POOL_IDLE_TIMEOUT`, `DB_POOL_MAX_LIFETIME` and `DB_CONNECTION_TIMEOUT`, and `grep -rn DB_POOL_MAX src/core src/bootstrap` finds no reader. Generated Postgres apps call this function (apps/pg-app/src/bootstrap/database.ts:19).
- Proof: by reading (path above); `grep -rn "DB_POOL_MAX\|max: 5" src/core src/bootstrap` shows only the schema declaration and the hard-coded 5.
- Impact: each HTTP process, worker and outbox worker has at most 5 connections and no idle/lifetime/connect timeouts. Concurrency is capped and requests queue on the pool under load. The env schema suggests the pool can be tuned, but it cannot.
- Simplest fix: read the four variables in `resolveDatabaseOptions`, with the schema defaults, and pass them to Bun SQL. Not breaking.
- Effort: S

### DX-08 make:controller emits unbound prototype methods; four competing controller styles
- Severity: medium   Category: DX
- Evidence: packages/strata-cli/src/scaffold/makeController.ts:26 (`index(_request: Request): Response`, with the hint "Register its methods in src/routes/..."). Docs use arrow-field `BusinessRouteHandler`s (BUILDING-APPS.md:220-232). The starter HomeController uses constructor DI plus arrow fields. make:module builds a controller per request with bound methods (renderModule.ts, apps/modtest/src/modules/project/routes.ts).
- Proof: a generated-style controller with a constructor dependency, routed as `kernel.wrapPublicRead(new UnboundController('hi').index)`: typechecks, then `GET /m/unbound -> 500`, log `"undefined is not an object (evaluating 'this.greeting')"`.
- Impact: the generator's own shape breaks as soon as a dependency is added. Newcomers see four patterns and cannot tell which one is idiomatic.
- Simplest fix: make the make:controller template emit the documented arrow-field `BusinessRouteHandler` shape with constructor DI, and use that one shape in the starter, make:module and docs. Not breaking (app-owned files).
- Effort: S

### DX-09 With the default sync queue, a failing job turns a committed request into a 500
- Severity: medium   Category: bug
- Evidence: generated default `QUEUE_DRIVER=sync` (.env.example, config/app.ts). The controller calls `queue.dispatch(...)` as make:job advises (makeJob.ts:66). Generated README: "The synchronous queue handles jobs inline", with no mention of failures.
- Proof (my-app, job throws for even ids):
  ```
  POST /api/v1/tasks {"title":"boom1"} -> 500 {"error":"Internal server error."}
  GET  /api/v1/tasks -> [...{"id":6,"title":"boom1"}...]     (row committed, listener ran)
  $ bun strata queue:failed -> #1 send-task-reminder failed at ...
  ```
  With `QUEUE_DRIVER=redis` the same request returns 201 and the worker records the failure.
- Impact: the client sees a failure for a write that succeeded and retries, creating duplicates. Behaviour changes when the driver changes, so the drivers do not honour one QueueDispatcher contract.
- Simplest fix: the sync dispatcher records the failure and does not rethrow into the caller (as the Redis path does), or the docs state the difference. Prefer the former. Behaviour change.
- Effort: S

### DX-10 No testing story for applications
- Severity: medium   Category: DX
- Evidence: the generated package.json has no `test` script and there is no `tests/` folder (AGENTS.md:94-96 says "do not assume this app defines test"). There is no testing guide in docs/. `@getstrata/core/testing` (src/core/testing.ts) only exports internal reset hooks, yet packages/strata-core/README.md says "Testing controls live on `@getstrata/core/testing`". `@getstrata/bootstrap/testing` has one cache reset.
- Proof: `apps/my-app/tests/tasks.test.ts` passes (2 tests, 1.0 s) but needs about 45 lines: `createAppServer({ environment, server: { port: 0 } })`, seeding, a hand-written cookie jar, a CSRF fetch, an `Origin` header and teardown. It also depends on the implicit boot migration (DX-12). Each login costs about 350 ms of password hashing.
- Impact: the "write and run a test" step has no obvious path, so tests in real apps will be sparse or slow.
- Simplest fix: ship `@getstrata/bootstrap/testing` helpers (`createTestApp`, an in-process `request()` client with a cookie jar, CSRF and `actingAs(user)`, fresh SQLite or a transaction per test) plus a generated `tests/` example and a `test` script. Not breaking.
- Effort: M

### DX-11 Dispatching a job from a controller needs a container token; there is no queue guide
- Severity: medium   Category: docs
- Evidence: `BusinessRequestPorts` (src/bootstrap/persistenceContracts.ts:43-48) has database, auth, policy and established, but no queue. make:job says "Dispatch it via queue.dispatch(...) from your controller" (makeJob.ts:66). The only way is `context.dependencies.container.resolve(APPLICATION_QUEUE)` in the route factory; `APPLICATION_QUEUE` is an alias of `CORE_QUEUE_TOKEN` (application.ts:853). docs/QUEUES.md is titled "Redis queue recovery and Streams rollout" and teaches manual `JobRegistry`/`createAppQueue` construction that generated apps never use.
- Proof: my working controller needed `new TaskController(context.dependencies.container.resolve(APPLICATION_QUEUE))` in routes/api.ts. No doc shows this.
- Impact: newcomers cannot find how to do the most common background-work task.
- Simplest fix: add `queue` (and an outbox publish port) to the request ports, or document the route-factory injection. Split QUEUES.md into "Jobs" (define, dispatch, test, run the worker) and "Redis operations". Not breaking.
- Effort: S-M

### DX-12 `dev`, `start` (non-production) and test boots apply pending migrations implicitly
- Severity: medium   Category: DX
- Evidence: src/bootstrap/application.ts:309 `const runMigrate = options.migrate ?? !production`. `createAppServer` (application.ts:813-815, used by `server.ts`, i.e. `strata dev` and `strata start`) keeps that default, while `createApp` forces `migrate: false` (809). Postgres apps also provision roles at boot (`provision: !production && runMigrate`, application.ts:391). Generated README: "Migrations are a deploy step, not a boot step."
- Proof (apps/mistakes):
  ```
  migrate:status -> [pending] ..._create_auto_applied
  bun strata dev  (4 s)      -> [up] ..._create_auto_applied (batch 4)
  migrate:rollback; bun strata start (APP_ENV=local) -> [up] again
  ```
- Impact: `bun --watch` restarts apply half-written migrations, which are non-atomic (DX-05). Staging-like environments with `APP_ENV=local` migrate on boot. Three entry points have three different defaults.
- Simplest fix: never migrate on boot by default; `strata dev --migrate` opts in. Use one default for `bootstrapApp`, `createApp` and `createAppServer`. Breaking (document in UPGRADING).
- Effort: S

### DX-13 Validation results are untyped; every request needs casts
- Severity: medium   Category: DX
- Evidence: src/core/validation/rules.ts:211 `validateObject(payload, schema): Record<string, unknown>`; docs/BUILDING-APPS.md:181 and the make:request template both use `body.title as string`.
- Proof (`apps/names/src/probe.ts`, tsc):
  ```
  const title: string = data.title;  -> TS2322: Type 'unknown' is not assignable to type 'string'.
  const n: number = data.n;          -> TS2322
  ```
  By contrast, model `where`/`create` typos and undeclared foreign keys are compile errors (good).
- Impact: casts in every request undo the type safety the models provide, and the framework's own cast ratchet discourages them.
- Simplest fix: infer the output type from the rules (`validateObject<S>(payload, schema: S): Infer<S>`, with rule builders carrying types) and let `FormRequest` derive its data type. Not breaking if added as an overload.
- Effort: M

### DX-14 Generator naming is inconsistent and sometimes wrong
- Severity: medium   Category: DX
- Evidence: makeModel.ts:59 appends `s`; makeListener.ts:43 strips a trailing `s` and treats the listener name as a model name when no event is given; makeJob.ts:28-34 writes `${slug}Job.ts`; renderModule.ts:25 uses the singular table `${moduleSlug}`.
- Proof:
  ```
  make:model Category|Status|Address|Box|Child -> tables categorys, statuss, addresss, boxs, childs
  make:job SendTaskReminder  -> src/jobs/send-task-reminderJob.ts   (class SendTaskReminderJob)
  make:listener NotifyTaskCreated -> "Model NotifyTaskCreated was not found. Create it with make:model ..."
  make:factory TaskFactory -> "Model TaskFactory was not found" (others accept the full class name)
  make:module Project -> table "project", routes "/projects" (outside /api/v1); --rls -> "module_task"
  exports: model/controller named, request/policy/job default
  ```
- Impact: schemas end up with misspelled table names that are hard to change later, and generators disagree on input and output conventions.
- Simplest fix: use a real inflector (or require `--table`). Use PascalCase file names everywhere, one export style (named), and the same argument convention for every generator. Require an explicit event for make:listener. Not breaking.
- Effort: S

### DX-15 make:policy grants `view` to everyone, including guests
- Severity: medium   Category: security
- Evidence: packages/strata-cli/src/scaffold/makePolicy.ts:33-34 (`view(_user: AuthUser | null, ...) { return true; }`), while the base class denies everything (src/core/auth/policy.ts:5-7) and docs describe deny-by-default policies (BUILDING-APPS.md:135). The generated policy types the resource as `unknown`, not as the model.
- Proof: generated `apps/my-app/src/policies/TaskPolicy.ts` (before my edit) returns `true` from `view` for a `null` user.
- Impact: wiring the generated policy as-is exposes reads to anonymous users.
- Simplest fix: generate `return user !== null && false /* TODO */`, or omit `view` so the base denies, and type the resource with the model's `ModelAttributes`. Not breaking.
- Effort: S

### DX-16 Common-mistake errors lack the name or value needed to fix them
- Severity: medium   Category: DX
- Evidence and proof (apps/mistakes):
  ```
  relation to unregistered model      -> TypeError: Model is not registered in this application.   (which model? register.ts?)
  dispatch job outside src/jobs       -> Error: Job is not registered with the queue worker registry.   (no job name)
  dispatch job without static jobName -> same message
  QUEUE_DRIVER=reddis                 -> TypeError: Unknown queue driver.   (no value, no allowed list; env schema pattern not applied first)
  migration missing name              -> Migrations require a name and up/down callbacks.   (no file; the no-default-export path does name the file)
  migration SQL error                 -> no such table: taks   (no migration name)
  unreachable Postgres                -> PostgresError: Failed to connect   (not which URL: runtime or migration)
  undefined route handler             -> HTTP route handler must be a function.   (no route path; stack does point to routes/api.ts)
  ```
- Impact: each mistake costs a debugging session instead of a one-line fix.
- Simplest fix: include the model, job, driver value with allowed values, migration file, connection role and route path in these messages, and validate the env schema before driver resolution. Not breaking.
- Effort: S

### DX-17 Starter auth schema has no user_id indexes and nothing prunes expired sessions or tokens
- Severity: medium   Category: performance
- Evidence: packages/strata-starter/src/renderMigrations.ts emits raw `CREATE TABLE IF NOT EXISTS` for `sessions`, `auth_one_time_tokens` and `api_tokens`, with no index statement anywhere in the generator (`grep -rni index src/renderMigrations.ts` finds nothing). Queries by user_id: src/bootstrap/web/session.ts:326, 336, 342-353 (revoke-all, revoke-others, list sessions); src/core/auth/oneTimeToken.ts:152. The default schedule (src/bootstrap/schedule.ts:34-55) only runs a heartbeat and the audit export, so expired sessions and consumed tokens are never deleted.
- Proof: by reading (paths above); the generated `0001_starter_schema.ts` contains five `CREATE TABLE IF NOT EXISTS` statements and no index.
- Impact: the sessions table grows by one row per login forever, and "log out everywhere", password reset and the sessions page become full scans at scale. `IF NOT EXISTS` also hides schema drift.
- Simplest fix: add `(user_id)` indexes (and `(expires_at)` on sessions) in the starter migrations, plus a scheduled prune task for expired sessions and tokens. Use the schema builder in starter migrations. New migration for existing apps.
- Effort: S

### DX-18 Docs that are wrong, missing or point at framework source
- Severity: medium   Category: docs
- Evidence:
  - docs/STARTER.md:114 "Every app has a Note model/schema": neither the README app nor the `--yes` app (`apps/def/src/models` contains only register.ts) has one.
  - docs/BUILDING-APPS.md:220-250: the controller and route example dead-ends (DX-02, DX-03).
  - docs/AUTH.md:87 `kernel.wrapAbility("products:create")` is shown with one argument; the signature needs a handler.
  - The generated README says "Run `bun run src/db/status.ts`" although `strata migrate:status` exists.
  - docs/DATABASE.md links 10 times into `../src/core/...` as the API reference for queries, schema, relationships and factories. Those links do not exist for npm users, and there is no reference for column types or relationship options.
  - packages/strata-core/README.md "Testing controls live on @getstrata/core/testing" (they are internal reset hooks, DX-10).
  - BUILDING-APPS "use --help for each command's options": `make:controller|request|policy|job --help` print only a usage line.
- Proof: the commands above; relative links are otherwise intact (`scripts/links.ts`: 31 files, 0 broken).
- Impact: a newcomer follows the docs into dead ends.
- Simplest fix: correct the listed lines and add a short API reference for the query builder, schema and relationships. Not breaking.
- Effort: S-M

### DX-19 Public surface too large, with duplicates and exposed internals
- Severity: medium   Category: simplicity
- Evidence: the `@getstrata/core` root exports 473 runtime names (plus types); there are 212 core and 43 bootstrap subpaths. `HttpKernel` exposes 32 public methods, including 26 `wrap*` (src/bootstrap/httpKernel.ts), and lifecycle internals `run`, `composed`, `group`, `dispose`, `ownThrottle` and `globalMiddleware` reach route factories. `wrapWebAuthenticated` and `wrapWebVerified` have identical bodies (httpKernel.ts:432-456). `wrapWebLogin(kernel, ...)` is a free function, unlike `kernel.wrapLogin`. Aliases: `APPLICATION_QUEUE = CORE_QUEUE_TOKEN`, `checkDatabase = pingDatabase`, `createScimAuthMiddleware = createScimAuthenticator`. The root exports `namespacedRedisKey`, which reads `process.env` rather than the boot environment (src/core/runtime/appKeyPrefix.ts:42-44).
- Proof: `scripts/aliases2.ts` run inside the app prints the three aliases above. `bun -e "Object.keys(await import('@getstrata/core')).length"` gives 473.
- Impact: hard to discover the one right way, and every exported name is something the project must keep stable.
- Simplest fix: reduce the kernel to a small builder (`route.auth().ability('x').policy('task','create')`), remove the duplicate wrap methods and aliases, make lifecycle methods private, and shrink the root barrel to the documented subpaths. Breaking.
- Effort: L

### DX-20 Generated project noise: formatting, dead features, redundant config
- Severity: low   Category: simplicity
- Evidence: with a Biome config set to the generator's own style, 20 of 31 generated `src` files would be reformatted (mixed 6-space indentation and blank-line runs in routes/api.ts and web.ts). Lint warnings include 3 unused private members (AuthController.ts:11, AuthWebController.ts:12). There are no lint, format or test scripts. SAML routes, controller code and an `auth_saml_assertions` table appear in every cookie app, although SAML is not a starter option. `seed()` lives in `src/db/migrate.ts`. `.strata/generator.json` (180 lines) and `strata.layers.json` duplicate each other and nothing reads them. `.env.example` has about 80 lines, including SAML, SIEM, Stripe and OIDC entries for a SQLite HTMX app. The default `DATABASE_URL` is written four times (config/app.ts:9, database.ts:10, database.ts:19, .env.example:12). `TENANCY_DRIVER` must equal the code value; `DB_CONNECTION` is ignored (DX-06). Migration numbering skips 0002 and 0003.
- Proof: `biome format src` in apps/fresh reported 20 files; `biome lint src` reported 8 warnings.
- Impact: new apps start with clutter that newcomers must read or delete.
- Simplest fix: run a formatter over generated output, emit only selected features, keep one metadata file and trim `.env.example` to the selected layers. Not breaking.
- Effort: M

### DX-21 `strata dev` does not restart for newly discovered jobs, listeners, modules or migrations
- Severity: low   Category: DX
- Evidence: packages/strata-cli/src/commands/dev.ts:12-14 (`bun --watch server.ts` watches the import graph only). Listeners, jobs and modules are discovered by directory scan (application.ts:403).
- Proof: after `make:listener NotifyTaskCreated tasks.created`, creating a task logged no listener output until I restarted the server manually; after the restart, `{"listener":"notify-task-created",...}` appeared.
- Impact: a new listener or job silently does nothing during development.
- Simplest fix: pass `--watch` paths for `src/jobs`, `src/listeners`, `src/modules` and `src/db/migrations`, or restart the dev server when files are added there. Not breaking.
- Effort: S

### DX-22 CLI and generator polish
- Severity: low   Category: DX
- Evidence: 20 of 31 commands in `strata help` have no description. The starter `--force` flag is documented as "Existing output paths are always rejected", i.e. it does nothing (parseArgs.ts:77, generate.ts:493-499). `strata migrate` prints only "Migrations applied." without listing what ran. The queue worker prints raw multi-line Bun source excerpts (`[QueueWorker] Job failed:  7 | ...`) instead of the structured JSON used by HTTP logs. The generated `.bun-version` is 1.4.4 while the repo pins 1.4.5. The make:factory output wraps `createFactory` and defines no default attributes.
- Proof: `bun strata help` and `bun strata queue:work` output in apps/my-app.
- Impact: minor friction.
- Simplest fix: add descriptions, remove `--force`, list applied migrations, and route worker errors through `appLogger`. Not breaking.
- Effort: S

### DX-23 A handler that returns a non-Response gives an empty 200
- Severity: low   Category: DX
- Evidence: route `GET: kernel.wrapPublicRead((async () => ({ ok: true })) as any, ...)`.
- Proof: `GET /m/plain-object -> HTTP/1.1 200`, empty body; the log reports status 200. TypeScript catches this without the cast; plain JS or `any` code does not.
- Impact: a silent wrong response.
- Simplest fix: assert `instanceof Response` after the handler and raise a 500 naming the route. Not breaking.
- Effort: S

---

## Checked and sound
- Generation, install, migrate, typecheck (tsc 7) and dev boot of the README app work and are fast; the generated app passes `bun run check` as generated.
- CSRF is enforced on `wrapAbility`/`wrapApi` POSTs (missing token -> 403). Cookie requests without `Origin` are rejected. Validation errors return 422 with field details; malformed JSON returns 400.
- Model typing: unknown columns in `where`/`create` and undeclared foreign keys fail to compile. `with('typo')` fails at runtime with "Task has no relation method ownr()".
- Error classes have the same identity whether imported from the root or a subpath (`NotFoundError`, `PolicyDeniedError`, `ValidationError`, `RecordNotFoundError`): status mapping and `instanceof` both work.
- An explicit boot `environment` (`APP_KEY_PREFIX`) is honoured for Redis queue keys.
- Undefined route handlers fail at boot. A missing `SESSION_SECRET`, or `REDIS_URL` missing for the redis cache or queue, fails fast with a clear message.
- `queue:work` (Redis lists) processes jobs and records failures; `outbox:work` starts and stops cleanly; `queue:failed` lists rows.
- `defineModelListener` fires after commit; a sync job sees the committed row.
- Relative links and anchors in README.md, docs/*.md and package READMEs: 31 files, 0 broken.
- Built packages: no unexpected runtime aliases beyond the three listed in DX-19.

## Not checked
- A full Postgres or MySQL walk. Generated Postgres apps provision and alter the shared `strata_app` role at dev boot, which would disturb other auditors; I only verified boot failure against an unreachable server.
- The interactive wizard, the SPA/React and hybrid frontends, and the Docker path.
