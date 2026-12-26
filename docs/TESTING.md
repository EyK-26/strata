# Testing applications

`useApplication()` boots the application of a test file and lets the test talk HTTP to it, with
its real routes, middleware, credentials and database.

```ts
import { test } from 'bun:test';

import { useApplication } from '@getstrata/framework/testing';

const app = useApplication();

test('an administrator creates a project', async () => {
	const admin = await app.user({ role: 'admin' });

	(await app.post('api.projects.store', { name: 'Roof' })).assertUnauthorized();

	const client = app.actingAs(admin);

	(await client.post('api.projects.store', {}))
		.assertInvalid('name')
		.assertJsonPath('code', 'validation_failed');
	(await client.post('api.projects.store', { name: 'Roof' }))
		.assertCreated()
		.assertJson({ name: 'Roof' });
	await app.assertDatabaseHas('projects', { name: 'Roof' });
});
```

## The test database

```sh
bun strata env:init      # writes TEST_* settings to .env
bun run db:migrate:test  # creates and migrates the test database
bun test
```

Tests use only `TEST_DATABASE_URL`, `TEST_MIGRATION_DATABASE_URL` and, with RLS,
`TEST_OPERATIONS_DATABASE_URL`, and the name of that database must contain `test`. Each test
file works in a copy of it, so files can run in parallel (`bun test --parallel`), and every test
starts from the migrated rows. The migration role needs `CREATEDB` and must own the database.
Other connections to it, such as a database console, are closed when a file starts, where the
migration role may close them.
Pending migrations are applied before the first file. After a changed migration the database is
emptied and migrated again: every object of `public`, as `bun strata migrate:fresh --test`
empties it, and the other schemas the migration role owns. A schema the migration role has no
`USAGE` on is not reset, even where the runtime role writes to it. The database, `public` itself and their
grants and settings stay. So does an extension another role installed, with the schema it is in;
extensions the migration role installed are dropped, for its migrations to create again.
A role that is not a superuser cannot create roles, so create the runtime and operations roles
yourself. `bun run db:fresh:test` rebuilds by hand.

## The application

Call `useApplication()` once at the top of a test file, or once per `describe` block. Create data
in a test, in `beforeEach` or in `afterEach`: the database is reset before each test, so none can
be made in `beforeAll`. The tests of a file share one database, so they do not run with `--concurrent`.

```ts
const app = useApplication({
	environment: { FEATURE_PUBLIC_READS: 'true' }, // settings for this file
	services: [valueService(RATES, fakeRates)], // replace a service by its token
	redis: true, // keep the Redis cache and queue drivers, on TEST_REDIS_URL
});
```

The cache is in memory and the queue runs jobs inline unless `redis` is set, and the request
rate limits are off unless `environment` sets them. `app.app` is the booted application and
`app.environment` its settings, for a second boot such as a worker.

## Users and requests

`await app.user()` creates a verified member with a password (`user.password`) and returns it.
`role: 'admin'` and `role: 'owner'` are roles in the workspace and enrol MFA (`user.code()`);
without tenancy `'admin'` is the application's administrator. `workspace`, `verified`, `mfa`,
`email` and `name` choose the rest, and `attributes` fills your own columns.

`app.actingAs(user)` is a client signed in with a session cookie, or with an API token in an app
without sessions. `actingAs(user, { abilities: ['projects:list'] })` sends a token with exactly
those abilities. Both are the credentials a login issues, so suspension, revocation and token
abilities apply to them.

`app.get/post/put/patch/delete` send requests as a guest; a client from `actingAs` has the same
methods. CSRF is handled. Paths of the API are asked for JSON and other paths as a browser asks,
so a guest on a web page is redirected to the login page, and a form posted after its page was
opened comes back to it when refused. A target is a path, a route name (`'api.projects.store'`) or a name
with its parameters (`['api.projects.show', { id }]`). Objects are sent as JSON; `FormData` and
`URLSearchParams` as they are. `{ match: response }` sends `If-Match` with the ETag of that
response, and `headers` sets anything else.

A response has `status`, `headers`, `text` and `json`, and these assertions, whose failure shows
the body and, for a server error, what the application logged:

- `assertStatus`, `assertOk`, `assertCreated`, `assertNoContent`, `assertUnauthorized`,
  `assertForbidden`, `assertNotFound`
- `assertJson` (a subset), `assertExactJson`, `assertJsonPath('data.0.name', 'Roof')`,
  `assertJsonCount(2, 'data')`, `assertSee('Roof')` (the body holds the text)
- `assertInvalid('name')`, `assertRedirect('/projects')` (path and query must both match, so a
  guest sent to sign in is `assertRedirect('/login?redirect=%2Fprojects')`), `assertHeader`,
  `assertCookie`
- `assertPage(Component, props)`: the body is that page, rendered by `view()` with exactly
  those props, as in `(await client.get('/projects/7')).assertPage(EditProject, { project })`

## Workspaces and data

Requests to `APP_URL` are served by workspace 1. `await app.workspace()` creates another, and
`app.user({ workspace })` a member of it. To send requests to it, map a host with
`tenants.publicHost` and pass `headers: { host }`.

`app.run(work, { workspace })` runs your code as the runtime role with models bound, and commits:

```ts
const project = await app.run(() => Project.create({ name: 'Roof' }), { workspace });
```

`assertDatabaseHas(table, where)`, `assertDatabaseMissing(table, where)` and
`assertDatabaseCount(table, count, where)` read the same way. Encrypted columns, such as a
user's email, do not match their plain value.

## Fakes

Each test starts with these empty.

| What          | Use                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------ |
| Mail          | `app.mail.sent()`, `assertSent(predicate)`, `assertNothingSent()`                                |
| Jobs          | `app.queue.assertPushed(Job, payload)`, `assertNotPushed`; `app.queue.fake()` stops them running |
| Events        | `app.events.assertDispatched(name, payload)`; `app.events.fake()` stops listeners                |
| Files         | `app.storage.assertExists(path, { workspace })`, `assertMissing`, `assertNothingStored()`        |
| Outbound HTTP | `app.http.fake(url, { status, json })`, `assertSent(url)`; any other outbound request fails      |
| Outbox        | `await app.outbox.drain()` runs the due deliveries                                               |
| Schedule      | `await app.schedule.run(date)` runs the tasks due then                                           |
| Clock         | `app.travelTo(date)`, `app.travelBack()`; the database keeps its own time                        |

A URL in `app.http.fake` may end in `*`. Requests to `localhost`, `127.0.0.1` and `[::1]` are not
blocked unless faked, so a test can start a server of its own. A request the application sends
while it boots fails the boot: replace the service that sends it. Trace and audit export endpoints
of the environment are cleared.

## Run tests

`bun strata test` runs Bun's test runner from the application directory. It refuses a
production or staging environment.

```sh
bun strata test                          # every test file
bun strata test Product Order            # files whose path contains either word
bun strata test -t "creates a product"   # tests whose name matches
bun strata test --bail                   # stop at the first failure (--bail=3: the third)
bun strata test --watch                  # rerun when an imported file changes
bun strata test --failed                 # only the files that failed last time
```

`--timeout <ms>`, `-u`/`--update-snapshots` and `--coverage` mean what they mean to
`bun test`. Everything after `--` reaches `bun test` unchanged, for example
`bun strata test -- --rerun-each=5`. `--database` checks the isolated `TEST_*` settings
before launching.

`--failed` reads the JUnit report that each run leaves in
`node_modules/.cache/strata/test-report.xml`: a file failed when a test, a hook or the
file itself threw. It takes no file filters, and it says so when no run is recorded or
nothing failed. The record is that of the last run, so a run with path filters records
only the files it ran, and one with `--bail` only those it reached. A run that ends
without a report (a crash, a failing preload or no matching file) leaves no results:
`--failed` then exits non-zero until a run finishes. A `-t` run, a `--watch` run and a
run with its own `--reporter` after `--` leave the record as it was.

Use native HTTP tests for WebSockets, static bundles and proxy behavior.
