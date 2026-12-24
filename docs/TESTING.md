# Testing applications

Use `@getstrata/bootstrap/testing` to boot your real HTTP routes, middleware and
credentials in process. Start with the generated `tests/http.test.ts`.

## Prepare a disposable database

Set `TEST_DATABASE_URL` and `TEST_MIGRATION_DATABASE_URL` in the private test
environment. For RLS, also set `TEST_OPERATIONS_DATABASE_URL`. Each connection
uses its normal separate role and points at the same dedicated test database.
A URL cannot show that two names reach one server, such as a DNS or Docker alias, or a
pooler on another port, so give the tests a database name of their own.
From the app directory, run:

```sh
bun install
bun strata env:init
bun run db:migrate:test
bun test
```

`bun run db:fresh:test` (`strata migrate:fresh --test`) drops the test schema and applies
the current migrations again, for example after editing one that already ran. `--test`
also works with `migrate:status` and `migrate:rollback`. All four need no `--force`, and refuse
`--test` in a production or staging environment, which includes one where `APP_ENV` and
`NODE_ENV` are both unset. The generated `.env` sets `APP_ENV=local`; in a job without it, set
`APP_ENV=test`.

A generated RLS app initializes workspace 1 when the database is empty. The smoke
test checks `/ready` against the application's migration inventory and exercises
its real authentication routes. A missing required test URL skips the generated
smoke test. Require these settings in CI when a suite depends on them.

Keep suite data isolated by giving concurrent test processes separate databases.
For a clean schema in a sequential suite, call `resetTestDatabase(migrations,
process.env, { rls: true })` before boot, or after all connections to that test
database have stopped. Import `migrations` from `src/bootstrap/createApp.ts`.
The helper requires all relevant `TEST_*` URLs, checks them against application
targets, replaces the test public schema, and applies the current migrations.
For individual tests, create distinct workspaces and fixture accounts. Fixture
work commits before the request so handlers can read it through their own
connections.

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

## Real credentials and workspace fixtures

```ts
import { createTestApp, testEnvironment } from '@getstrata/bootstrap/testing';

import { createApp } from '../src/bootstrap/createApp.ts';

const environment = testEnvironment(process.env, { rls: true });
if (!environment) throw new Error('Configure the test database URLs.');

const test = await createTestApp({
	environment,
	start: (environment) => createApp({ environment, testing: {} }),
});

try {
	const fixtures = test.app.testFixtures;
	if (!fixtures) throw new Error('Enable testing in the boot options.');

	const account = await fixtures.users.create({ workspaceId: 1, role: 'owner' });
	const browser = test.client();
	await browser.withCsrf();
	const login = await browser.postJson('/api/v1/auth/login', {
		email: account.email,
		password: account.password,
		mfa_code: account.code(),
	});
	if (!login.ok) throw new Error(`Login failed with HTTP ${login.status}`);
	await login.text();

	const response = await browser.get('/api/v1/auth/me');
	// Assert the returned identity or call your own workspace route.
	await response.text();
} finally {
	await test.stop();
}
```

This example uses a cookie application with RLS and MFA. In an API-only bearer
app, send login JSON directly to `/api/v1/auth/login` and pass the issued token
to `client.actingAs({ bearer: token })`. In a React app with API tokens, request
one through `/api/v1/auth/tokens`. Request each token ability your route enforces.
The test client uses real sessions and opaque tokens. Each client owns a separate
cookie jar. TOTP code generation respects the application’s normal replay rule.
Create a fresh account when testing independent sign-ins in the same time step.

`fixtures.users.create({ verified: true })` creates a verified member. For
`role: 'admin'` and `role: 'owner'`, boot with verification and MFA configured.
The fixture saves the real account credentials and active workspace membership.
The application's workspace policy and token abilities still gate each action.
`fixtures.users.delete(account.id)` removes the account and the rows that cascade from it.

A token calling a resource needs the action's ability; a session does not, and the
policy decides for both. Request them at login:

```ts
const login = await client.postJson('/api/v1/auth/login', {
	email: account.email,
	password: account.password,
	abilities: resourceAbilities('products'), // from @getstrata/core/http/resources
});
```

Create another workspace with `await fixtures.workspaces.create()` and run work
through the restricted runtime role with `fixtures.workspaces.run(id, work)`.
For example, within a test with a registered `Product` model:

```ts
const workspace = await fixtures.workspaces.create();
const product = await fixtures.workspaces.run(workspace.id, (db, tenant) =>
	db.model(Product).create({ name: 'Test product' }, { tenant_id: tenant.id }),
);
```

A generated factory can wrap the same bound model call in its persistence
callback. Pass workspace ownership through the guarded argument when the column
is outside `$fillable`. Keep other workspaces out of the selected transaction.
The generated host resolver defaults to workspace 1 in test. To exercise HTTP
against more workspaces, configure a `createPublicTenancy` resolver in the app
that maps each test origin to its fixture workspace.

## Background work

To replace any registered service for one boot, pass
`testing: { services: [valueService(TOKEN, fake)] }`; see
[application services](application-providers.md#application-services).

Supply a per-boot mail recorder to assert actual messages produced by the
application. Access the real boot through `test.app`.

```ts
import { createMailRecorder, createTestApp, runTestSchedule } from '@getstrata/bootstrap/testing';

const mail = createMailRecorder();
const test = await createTestApp({
	environment,
	start: (environment) => createApp({ environment, testing: { mail: mail.driver } }),
});

try {
	// Make a request and consume its response. The transaction must commit before delivery.
	const fixtures = test.app.testFixtures;
	if (!fixtures) throw new Error('Enable testing in the boot options.');
	const { processed, reachedLimit } = await fixtures.outbox.drain({ maxDeliveries: 20 });
	const deliveredMail = mail.sent();
	// Assert processed, reachedLimit and deliveredMail for the workflow under test.

	const schedule = createSchedule(test.app, environment);
	const ran = await runTestSchedule(schedule, new Date('2026-01-05T12:00:00Z'));
	// Assert ran and the scheduled task’s persisted effects.
} finally {
	await test.stop();
}
```

Import `createSchedule` from your generated `src/bootstrap/schedule.ts`.
`runTestSchedule` runs the real tasks due at the supplied time with in-memory
leases. Reuse the same schedule to verify that an occurrence runs once. Test
Redis coordination separately when leases across processes are part of the feature.

`outbox.drain()` runs the SQL worker’s real claims and listener transactions for
currently due deliveries. The number processed includes attempted deliveries.
Check their persisted effects or failure records to assert success. Delayed
retries remain pending. A `reachedLimit` result means the drain stopped at its
bound, so another delivery may still be due. You can assert that a rolled-back
publish delivers zero events. The long-running outbox transport's `start()`
returns its completion promise. Use the bounded drain for feature tests.

The default test queue runs registered jobs inline through the normal executor.
Dispatch the job as usual, then assert its database changes or recorded mail.
In-process events also run their real listeners when you await `events.dispatch`.
A dedicated `TEST_REDIS_URL` and `testEnvironment(process.env,
{ rls: true, redis: { queue: true, cache: true } })` opt into Redis tests with
an isolated application key prefix. Reuse the resulting environment for both
boots. Start the second app with `mode: 'worker'`, call
`await workerApp.worker.processNext()` to handle one eligible message, and
stop it when done. A fresh Redis server keeps queue tests independent.

## Client and application cleanup

Use `withCsrf()` for cookie JSON writes. It fetches `/api/v1/auth/csrf`, stores
the cookie and sends the token in `X-CSRF-Token` with the originating URL.
Use `postJson`, `putJson`, `patchJson` and `deleteJson` for resource writes. The body on `deleteJson` is optional. Use `postForm` for URL-encoded fields and `request` for other inputs. Redirects
are returned as responses. The client handles one origin and honors cookie
paths, expiry and the Secure attribute.

`test.stop()` closes all its clients, drains active responses and stops the
application. When borrowing an application with `createTestClient`, close the
client and stop that application through `app.application.stop()` yourself.
Use native HTTP tests for WebSockets, native static bundles, proxy behavior
and socket-specific behavior. `routeHandler(routes, path, method)` calls one
registered handler directly when you need to omit transport behavior.

## Fluent assertions and per-application fakes

```ts
import { assertDatabaseHas, assertResponse } from '@getstrata/bootstrap/testing';

import { Product } from '../src/models/Product';

const response = await assertResponse(client.postJson('/api/v1/products', { name: 'Book' }));
response.assertCreated().assertJsonPath('name', 'Book');
await assertDatabaseHas(Product.query().where({ name: 'Book' }));
```

Use a client authenticated through the normal cookie or token flow. The assertion
helper consumes the response body once. It also checks redirects, exact JSON,
status codes and validation keys such as `items.0.name`. Database assertions
accept scoped queries and model lookups. Select the workspace first. For example
use `assertDatabaseCount(query, 2)`, `assertDatabaseMissing(query)`,
`assertDatabaseEmpty(query)`, `assertSoftDeleted(query)` or
`assertModelExists(Product, id)` and `assertModelMissing(Product, id)`.

Create a fresh `fakeMail()`, `fakeQueue()`, `fakeEvents()` or `fakeStorage()` per test
and inject its `driver` into the service under test.

| Fake          | Assertions                                                                                    |
| ------------- | --------------------------------------------------------------------------------------------- |
| `fakeQueue`   | `assertPushed`, `assertNotPushed`, `assertPushedTimes`, `assertNothingPushed`                 |
| `fakeEvents`  | `assertDispatched`, `assertNotDispatched`, `assertDispatchedTimes`, `assertNothingDispatched` |
| `fakeMail`    | `assertSent`, `assertNotSent`, `assertSentTimes`, `assertNothingSent`                         |
| `fakeStorage` | `assertExists`, `assertMissing`, `assertNothingStored`                                        |

Queue assertions take the job class, which matches its instances and subclasses. The
optional second argument of queue and event assertions is the expected payload, compared
deeply, or a predicate:

```ts
const queue = fakeQueue();

await completeTask(queue.driver, 7); // dispatches `new RecountTasksJob()`
queue.assertPushed(RecountTasksJob, { projectId: 7 });
queue.assertPushed(RecountTasksJob, (payload: { projectId: number }) => payload.projectId > 0);
queue.assertPushedTimes(RecountTasksJob, 1);
```

`fakeQueue` rejects the payloads a real queue rejects, such as a `Date` or an `undefined`
value. When a job was pushed with another payload, the failure lists what was recorded.
`assertSent`, `assertNotSent` and `assertSentTimes` take a predicate over the recorded
message first. These doubles check calls at the injected boundary. Use the real queue and
outbox for transaction, retry and delivery tests. Use real storage for path policy tests.
