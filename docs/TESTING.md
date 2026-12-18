# Application HTTP tests

Import createTestApp and createTestClient from @getstrata/bootstrap/testing. They are
test-only exports; application boot, authentication, authorization and middleware remain
the same as in production. No database, migrations, users, listener or persistence
authority is created implicitly.

    import { createTestApp } from '@getstrata/bootstrap/testing';
    import { createApp } from './src/bootstrap/createApp';

    const test = await createTestApp({
      environment: testEnvironment,
      origin: 'https://app.test',
      start: environment => createApp({ environment, migrate: false }),
    });

    try {
      const guest = test.client();
      const browser = test.client();
      await browser.withCsrf();
      await browser.postJson('/api/v1/auth/login', { email, password });
      const response = await browser.get('/api/v1/auth/me');
      // Assert status and body with your normal test runner.
    } finally {
      await test.stop();
    }

The factory receives a frozen copy of the explicitly supplied environment. The helper
owns the application returned by that factory and stops it after draining its clients.
Use the normal command boot (createApp's default) to avoid a socket. Schema preparation
and fixtures are separate, explicit test setup. A minimal application can supply its
own already-composed route map and Application without any persistence bindings.

Requests run in process through the same route/method conversion, request metadata,
body limits, deadlines and composed application middleware as native HTTP. Standard
static paths, named parameters and terminal wildcards are supported. Transport-only
file/directory/HTML bundles, WebSockets and handlers requiring a native server are
rejected explicitly; use native HTTP tests for those and for proxy/socket behavior.
No socket peer is invented. Redirects are returned without following them.

Each client has its own cookie jar, bearer credential and CSRF token. Cookie path,
expiry and Secure restrictions are honored for its one configured origin. Cross-origin
URLs, conflicting Host headers and cookies for another host are rejected. The helper
does not emulate a full browser or run JavaScript.

actingAs({ bearer: token }) mutates only that client, clears prior cookies/CSRF state
and supplies the real bearer credential. The application's guard must authenticate it;
there is no user-object impersonation, development-header toggle or authorization
bypass. It works with production settings. Use real login routes for cookie sessions.
asGuest() mutates the client and clears all cookies, bearer credentials and CSRF state.
Already admitted requests keep their captured credentials, and their late responses
cannot restore a cleared session.

withCsrf(path?) performs a real GET to a JSON endpoint returning { token }. The default
path is /api/v1/auth/csrf. Its response cookie stays in the jar. Later writes send the
token in X-CSRF-Token and the client's origin in Origin. Nothing is signed or minted
by the helper. CSRF is explicit: writes without withCsrf still exercise normal refusal.
postJson and postForm set their appropriate content types; request accepts RequestInit
for other methods, headers and cancellation.

Consume response bodies as usual. Client close cancels unread bodies and request
signals and waits for actual producers, including work surviving a response deadline.
close() closes only that client. Test-app stop closes every client before stopping the
application, is idempotent and reports real cleanup failures. New requests are rejected
after client or application shutdown. createTestClient borrows an already running
application; close it and stop that application through its original owner.

To call one handler without the client, read it out of a route map with routeHandler
from the same module: `routeHandler(routes, '/api/v1/orders', 'POST')`, with the
`routes` a boot returns, gives `(request) => Promise<Response>`. A bare handler serves GET and HEAD (every method on a
`/*` path) and a static `Response` serves a fresh copy per call. It throws when the map
has no handler for that method, and the returned function rejects when the handler
produces no `Response`. It calls the handler directly: the server's transport (request
budgets, CORS, the not-found fallback) does not run.

Generated React SSR and API applications include tests/http.test.ts and bun test.
Export `TEST_DATABASE_URL` (runtime role) and `TEST_MIGRATION_DATABASE_URL`
(migration owner) in a private shell for the same dedicated test database. RLS
apps also need `TEST_OPERATIONS_DATABASE_URL` for its separate operations role.
Keep development and production databases separate. From the generated app root,
run migrations in a subshell so the overrides expire when the command exits.
Omit the operations line for apps without RLS.

```sh
(
  export DATABASE_URL="${TEST_DATABASE_URL:?required}"
  export APP_DATABASE_URL="$DATABASE_URL"
  export MIGRATION_DATABASE_URL="${TEST_MIGRATION_DATABASE_URL:?required}"
  export OPERATIONS_DATABASE_URL="${TEST_OPERATIONS_DATABASE_URL:?required}"
  bun run db:migrate
)
```

`TEST_MIGRATION_DATABASE_URL` is only a shell variable for this example. The HTTP
test needs no migration credentials. Guest requests in RLS apps require the default workspace. On a
freshly migrated empty test database run
`INSERT INTO tenant (slug) VALUES ('default') RETURNING id;` once through
`TEST_OPERATIONS_DATABASE_URL` (the runtime role cannot write `tenant`) and confirm ID 1.
Run `bun test tests/http.test.ts`. Missing test runtime or required operations URLs skip the example. Keep the application
secrets from your private test environment; the helper does not supply production
credentials or provision roles. The example uses the array cache, synchronous queue and
log mail explicitly, verifies readiness and, for React, renders the real home page.
