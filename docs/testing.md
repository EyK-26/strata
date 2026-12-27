# Testing

`useApplication()` boots your application once for a test file, with its real routes,
middleware and database.

```ts
// tests/feature/Products.test.ts
import { test } from 'bun:test';

import { useApplication } from '@getstrata/framework/testing';

const app = useApplication();

test('an administrator creates a product', async () => {
	const product = { name: 'Lamp', price: '19.90' };

	(await app.post('api.products.store', product)).assertUnauthorized();

	const client = app.actingAs(await app.user({ role: 'admin' }));

	(await client.post('api.products.store', {})).assertInvalid('name');
	(await client.post('api.products.store', product)).assertCreated().assertJson({ name: 'Lamp' });
	await app.assertDatabaseHas('products', { name: 'Lamp' });
});
```

## Run

```sh
bun strata env:init      # adds TEST_* settings to .env
bun run db:migrate:test  # creates and migrates the test database
bun test
```

Tests use only `TEST_DATABASE_URL` and `TEST_MIGRATION_DATABASE_URL` (with workspaces also
`TEST_OPERATIONS_DATABASE_URL`). The database name must contain `test`, and the migration role
needs `CREATEDB` and must own it. Each file works on its own copy, so `bun test --parallel`
works, and every test starts from the migrated rows. Tests refuse a production or staging
`APP_ENV`. `bun run db:fresh:test` rebuilds it, which an edit to an applied
migration needs.

`bun strata test` runs the same tests and takes file names, `-t <name>`, `--bail`, `--watch`,
`--failed` (the files that failed last time) and `--coverage`.

## The application

Call `useApplication()` at the top of a file or a `describe` block. Create data in a test or in
`beforeEach`, not in `beforeAll`: the database resets before each test.

```ts
// tests/feature/Listing.test.ts
import { useApplication } from '@getstrata/framework/testing';

const app = useApplication({
	environment: { RATE_LIMIT_PER_MINUTE: '1000' }, // settings for this file
	redis: true, // keep the Redis drivers, on TEST_REDIS_URL
});
```

`TEST_REDIS_URL` must name another server than `REDIS_URL`; in a generated app it is the `redis-test`
service of Compose.

`services: [valueService(TOKEN, fake)]` replaces a service. Without `redis`, the cache is in memory and jobs run inline.

## Users and requests

`await app.user()` creates a verified member with a password (`user.password`). Options: `role`
(`'admin'` or `'owner'`, which also enrols MFA (`user.code()` gives a code), or `null` for an account
that is no member of the workspace), `verified`, `mfa`,
`workspace`, `email`, `name` and `attributes`.

`app.actingAs(user)` is a signed-in client. `actingAs(user, { abilities: ['products:list'] })`
sends an API token with those abilities.

With [`tenants.subdomains`](workspaces.md), the client of a user of another workspace sends to that
workspace's subdomain, and `app.visiting('acme')` is a guest there; it takes a slug, an id or what
`app.workspace()` returns.

`app.get/post/put/patch/delete` send requests as a guest; a client has the same methods. CSRF is
handled. A target is a path, a route name, or `['api.products.show', { id }]`. A plain object is
sent as JSON, `FormData` and `URLSearchParams` as they are. `{ form: values }` is sent as a browser
posts a web form: `false`, `null` and `undefined` send nothing.
`{ match: response }` sends `If-Match` with that response's `ETag`; `headers` sets anything else.

Each client keeps the cookies it is sent, so a guest's cart carries to the next request. A
`cookie` header joins them and wins only for the names it holds: the client stays signed in.

Options of one request: `headers`, `query` (`{ page: 2 }`) and `match`. To reach another
workspace's host, send `headers: { host: 'acme.test.local' }`. `app.schedule.run(date)` runs
each due task once per minute, as `schedule:run` does: a second run at the same minute, or at an
earlier one, does nothing.

## Assertions

| Assertion                                                                     | Checks                                    |
| ----------------------------------------------------------------------------- | ----------------------------------------- |
| `assertStatus`, `assertOk`, `assertCreated`, `assertNoContent`                | The status.                               |
| `assertUnauthorized`, `assertForbidden`, `assertNotFound`                     | The refusal.                              |
| `assertJson` (subset), `assertExactJson`, `assertJsonPath`, `assertJsonCount` | The body.                                 |
| `assertSee(text)`                                                             | The body holds the text.                  |
| `assertInvalid('name')`                                                       | The request was refused for those fields. |
| `assertRedirect('/path?query')`                                               | The redirect target.                      |
| `assertHeader`, `assertCookie`                                                | Headers.                                  |
| `assertPage(Component, props)`                                                | That page with exactly those props.       |

A response also has `status`, `headers`, `text` and `json`. A failed assertion shows the body and
any server error.

## Data and workspaces

`app.run(work, { workspace })` runs your code with models, and commits:

```ts
// tests/feature/Seed.test.ts
import { test } from 'bun:test';

import { useApplication } from '@getstrata/framework/testing';

import { Product } from '../../src/models/Product.ts';

const app = useApplication();

test('counts products', async () => {
	await app.run(() => Product.create({ name: 'Lamp', price: '1.00' }));
	await app.assertDatabaseCount('products', 1);
});
```

Also `assertDatabaseHas(table, where)` and `assertDatabaseMissing`. Encrypted columns, such as a
user's email, do not match their plain value. `await app.workspace()` creates a second workspace.

## Fakes

Each test starts with them empty. Account mail, which goes out after its response, has been sent
when a test receives that response.

| What          | Use                                                                            |
| ------------- | ------------------------------------------------------------------------------ |
| Mail          | `app.mail.sent()`, `assertSent(predicate)`, `assertNothingSent()`              |
| Notifications | `app.notifications.assertSent(predicate)`, `sent()`; channels still deliver    |
| Jobs          | `app.queue.assertPushed(Job, payload)`; `app.queue.fake()` stops them running  |
| Events        | `app.events.assertDispatched(name)`; `app.events.fake()` stops listeners       |
| Files         | `app.storage.assertExists(path)`, `assertMissing`, `assertNothingStored()`     |
| Outbound HTTP | `app.http.fake(url, { status, json })`, `assertSent(url)`; other requests fail |
| Outbox        | `await app.outbox.drain()` runs the due deliveries                             |
| Schedule      | `await app.schedule.run(date)`                                                 |
| Clock         | `app.travelTo(date)`, `app.travelBack()`; the database keeps real time         |

Tokens expire too: call `actingAs` again after a long jump.

A URL may end in `*`. Requests to `localhost` are not blocked. A request the application sends
while booting fails the boot: replace that service.

## When something fails

| Message                                    | What to do                                                  |
| ------------------------------------------ | ----------------------------------------------------------- |
| The test database name must contain `test` | Rename `TEST_DATABASE_URL`.                                 |
| The schema is behind the application       | `bun run db:migrate:test`.                                  |
| `permission denied` to create a database   | Give the migration role `CREATEDB`.                         |
| A test passes alone and fails in a file    | Data made in `beforeAll` is reset. Move it to `beforeEach`. |
