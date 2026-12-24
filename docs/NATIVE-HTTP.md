# Native Bun HTTP configuration and request limits

`createWebServer` keeps Strata's native route conversion, CORS preflights, request metadata, public assets and fallback handler composition. Its `native` option exposes Bun's typed TCP server configuration, including hostname, TLS, idleTimeout, reusePort, development, id, error and WebSocket handlers. Port remains the top-level option. `fetch`, `routes`, `port` and `unix` inside `native` are rejected at runtime as well as excluded from its type. This API does not expose Unix-domain listening; it requires a TCP port.

```ts
import { createWebServer } from '@getstrata/bootstrap/web/server';

const server = createWebServer<{ userId: number }>({
	port: 3000,
	native: {
		hostname: '0.0.0.0',
		idleTimeout: 30,
		maxRequestBodySize: 1_048_576,
		development: false,
		websocket: {
			message(socket, message) {
				socket.send(`${socket.data.userId}:${message}`);
			},
		},
	},
	onRequest(request, nativeServer) {
		// Runs once on native routes, synthesized preflights, assets and fallback.
		// Returning a Response short-circuits dispatch.
		if (request.headers.has('x-maintenance')) return new Response('Unavailable', { status: 503 });
		nativeServer.timeout(request, 30);
	},
	handle(request, nativeServer) {
		// Authenticate/authorize and validate origins in the application first.
		if (new URL(request.url).pathname === '/socket') {
			if (nativeServer.upgrade(request, { data: { userId: 1 } })) return undefined;
			return new Response('Upgrade failed', { status: 400 });
		}
		return new Response('Hello');
	},
});
```

## Response policy and environment

The server takes CORS origins and extra request headers, the body and upload limits, proxy trust and the production flag (which sets Bun's `development` default) from one response policy, resolved once:

- Pass `responsePolicy`, for example `resolveHttpResponsePolicy(env)` from `@getstrata/bootstrap`, to use a policy you already resolved. Boot does this, so the server reads no environment of its own. To approve more CORS request headers, change the policy's `cors.additionalAllowedHeaders`; there is no separate `cors` option.
- Without `responsePolicy`, the server resolves the policy from `env`. It never reads the live `process.env`: with neither option the framework defaults apply, which are production settings (`development: false`, only `http://localhost:3000` as a CORS origin, no proxy trust).

When both are passed, `responsePolicy` wins and `env` is not read.

`handle(request, server)` receives the actual Bun server. With a WebSocket handler configured, `undefined` preserves Bun's successful-upgrade contract; return `null` for the framework 404. A handler may take only the request. WebSocket upgrades belong in the fallback `handle`; application native route maps keep their Response/404 contract. Native `error` uses Bun's error-handler contract. Experimental controls inherited from Bun's types are not independently qualified by Strata.

`onRequest` covers native registered routes as well as fallback/asset requests, with socket metadata already installed and route templates available for native dispatch. Explicit OPTIONS and synthesized CORS preflights also run the hook once. Bun transport rejection before dispatch cannot execute this hook. Keep business work out of the hook: it runs for every dispatched request. A hook is not a substitute for authentication, tenant resolution or CORS policy.

## Route methods

A route value is a method map (`{ GET, POST, ... }`), a bare handler, a static `Response` or a native Bun file, directory or HTML bundle. A bare handler serves `GET` and `HEAD` only. `OPTIONS` goes to CORS and every other method, including `TRACE` and extension methods such as `PROPFIND`, gets `405` with an `Allow` header, as on a method map; a method Bun does not know at all gets `501` from Bun before any route runs. Declare a method map to accept writes. A bare handler on a wildcard path (`/prefix/*`) is a fallback, such as a catch-all 404, and answers every method. A bare handler owns its path: it cannot be merged with a method map for the same path. The runtime inventory records both `GET` and `HEAD`. OpenAPI includes `GET` and any `HEAD` operation you explicitly declare or document. Only a `:` at the start of a segment names a parameter: `/files:batchGet/:id` has the one parameter `id`, as Bun routes it.

Bun serves native values itself, so module middleware, security headers and request budgets do not apply to them. An HTML bundle answers `GET` and `HEAD`; `OPTIONS` goes to CORS and `POST`, `PUT`, `DELETE`, `PATCH` and `TRACE` get `405`, in development and production alike. A file or a directory (on a `/prefix/*` path) answers every method. Route inventories list them that way. Passed straight to `Bun.serve` instead, a bare bundle follows Bun: `GET` and `HEAD` in development, every method in production.

## Unknown paths

The framework 404, for a path no route serves or a handler that returns `null`, is JSON (`{"error":"Not Found"}`, `Cache-Control: no-store`) in an API-only application (`FRONTEND_MODE=api`), whatever the client accepts. With views enabled it is JSON for a request that prefers JSON (an `/api/` path, or `Accept: application/json` without `text/html`) and the HTML error page otherwise.

## Request identifiers and handler responses

An incoming `X-Request-Id` is a correlation hint. The framework accepts
one to 200 visible ASCII characters excluding double quotes and backslashes.
An absent or invalid value gets a generated UUID. The request ID middleware
echoes the selected value in the response.

Kernel route handlers return a `Response` or `Promise<Response>`. If a
handler returns any other value, the framework logs the route template and
returns a neutral 500. Application error handling selects the route's error
format. Errors escaping the entire request pipeline use a neutral JSON 500.

Configure application hooks through `defineApp({ http: … })`:

```ts
http: {
  beforeAuthentication({ method, url, headers }) {
    auditRequest(method, new URL(url).pathname, headers.has('authorization'));
  },
  renderError({ status, message, details }) {
    return { errors: [{ code: status, detail: message, fields: details }] };
  },
},
```

`beforeAuthentication` runs after transport admission and before credential
verification on application routes. It can observe headers and throw a typed
HTTP error. SCIM and signature-authenticated integrations own their own admission.
`renderError` supplies a synchronous, JSON-serializable body for framework JSON
errors, including validation, credential refusals and missing routes. The framework
still supplies the response status, headers and request ID. If rendering fails,
the standard error body is used. SCIM retains its protocol envelope and browser
error pages use the configured web view. Responses created directly by a route
or an integration retain their own payloads.

Use the HTTP hooks or the route's `middleware` option to extend requests. Declare
the additions through the kernel so all route policies stay on the same handler.

`composeMiddleware` skips a hole in a sparse middleware list (for example
`[auth, , audit]`) and continues with the next entry; a hole never ends the chain
before the handler runs.

## Conditional requests

`FEATURE_ETAG` is on unless it is set to exactly `false`.

- `cachedJson` and `conditionalJsonResponse` derive a weak `ETag` from the
  complete serialized JSON. A cache miss serializes the payload once. Responses
  default to `Cache-Control: private, must-revalidate` and vary by `Authorization`
  and `X-Tenant-Id`. Application cache restrictions and existing `Vary` fields
  carry through to `304 Not Modified`.
- `kernel.bindModel` and `kernel.bindModelByKey` handle a validator supplied by
  the response. A stable row-only view can set `etag: true` on its record policy
  to use the framework's strong row tag. Generated module views select this
  option for their fixed projections. The projection must produce stable bytes
  from the row, including across content negotiation variants. Use `etag: false`
  to leave conditional reads to the handler.
- A representation with loaded relationships, appends, computed fields or
  other request-dependent data can use the JSON helper or supply an `ETag`
  that covers the complete representation and its variants. A streaming view
  can provide its validator from its own metadata. The framework passes through
  the stream and can choose a bodyless 304 without reading it. Leave out the
  validator if there is no reliable version for that representation.

After lookup and authorization, conditional reads apply to `200 OK` responses
to GET and HEAD. HEAD and 304 responses carry no body. Redirects, partial
responses, and returned or thrown errors retain their normal handling.
When a conditional read supplies both headers, `If-Match` is evaluated first.

Use the strong `ETag` from a row-only read for `If-Match` on bound updates and
deletes. When using separate read projections or composite representations,
expose a stable row-only view for editing clients. Its tag tracks the loaded
row data. The composite tag tracks the bytes or version of the composite
representation. Generated model-backed resource controllers can opt into the
row validator when their show method is bound with `etag: true`.

API writes require `If-Match` by default. Web form submissions can omit it.
Set `requireIfMatch` to override the default. `If-Match` uses strong comparison,
so `W/` tags never match. `If-None-Match` uses weak comparison, so the same
opaque value can match with or without `W/`. Both accept a comma-separated
list of quoted tags or a lone `*` for an existing resource. An invalid
`If-None-Match` list has no match. A failed `If-Match`, a matching write
`If-None-Match`, or a missing required header yields 412. A record already
missing or concealed by authorization yields 404. Fetch a fresh row tag if
the client still has a weak tag from an older response.

For conditional writes on persisted framework models, the framework locks and
rechecks the complete database row before entering the action. It uses the
request's existing transaction in RLS and opens one for single-tenant routes.
Use the supplied model and action database ports for writes in that
transaction. If the row changes before the lock is acquired and the new
version still satisfies the preconditions, the binder resolves and authorizes
the row again under the lock. The route must still identify the same record.
A row deleted before lock acquisition returns 412. Use a full model lookup
for conditional updates and deletes. Lower-level secured binding resolvers can
accept an optional third argument and use that transaction during re-resolution.
Resolvers returning plain application objects must enforce atomicity in their
own storage operations.

With `FEATURE_ETAG=false`, the framework skips automatic validators and
precondition handling. Headers set by application handlers are retained.

## Request throttling

Routes declared with `kernel.route(handler)` or `kernel.routes(map)` on the default API
surface, generated module routes included, apply the API limit once per request. The limit
is `RATE_LIMIT_PER_MINUTE` requests per API identity, HTTP method and registered route in each 60-second window: a positive
integer, 120 when unset. An invalid value stops the application at boot. A route receives
its throttle after authentication and tenant resolution, before business work starts.
Web-surface routes (`{ surface: 'web' }`) and routes with an explicit `throttle` option
(`'login'`, `'register'` or a name registered with `defineThrottles`; see
[tenancy](TENANCY.md)) do not take the API limit.

The application owns the throttle store used by its kernels. With the memory
store, new API identities can share an overflow bucket after the ordinary
buckets fill. The default overflow allocation is 100 identities. Login,
registration and SCIM limits refuse requests when their stores have no
capacity. Set the generated memory store bound with `THROTTLE_MAX_BUCKETS`.

## Signed URLs

`@getstrata/core/http/signedUrl` signs same-origin absolute paths with an expiry in
whole seconds. `temporarySignedUrl`, `absoluteTemporarySignedUrl`,
`hasValidSignature`, `assertValidSignature` and
`createValidateSignatureMiddleware({ secret })` take the signing key explicitly. A
missing, non-string or blank (whitespace-only) key throws a `TypeError`
(`Explicit signed URL secret is required.`) instead of signing or verifying with it;
the middleware factory throws when it is created. The signature covers the path and
the sorted query, uses a key derived for this purpose, and is checked in constant
time. An expired, altered or unsigned URL fails verification, and
`assertValidSignature` and the middleware answer it with 403.

## Static file URL paths

Static handlers serve `/assets/*` plus `robots.txt`, `favicon.ico`,
`manifest.webmanifest` and `sitemap.xml` from the document root when a declared
route has not claimed the URL. They decode URL pathnames exactly once
before checking lexical containment in their document root. Encode filename
segments when constructing URLs: spaces, accents, `#`, `?` and literal `%` are
filename data. For example, the file `literal%20.txt` uses `literal%2520.txt` in a
URL. Encoded leading/trailing filename spaces are preserved. Malformed encoding,
null bytes, dotfiles and symlinks outside the document root are refused. Request admission runs
before file lookup. React pages use declared server-rendered routes; there is no SPA file-route fallback.

`assertUrlPathUnderRoot` consumes an encoded URL pathname. Do not decode it first.
`assertPathUnderRoot` and local storage treat percent signs literally and trim
outer whitespace. Framework-managed assets use ETag, Last-Modified and
`Cache-Control: public, max-age=0, must-revalidate`. Deploy fingerprinted assets
or apply compression at your asset host if your application needs them.

## Actual body limits

The default request body limit is `MAX_REQUEST_BODY_BYTES`, or 1 MiB when unset.
Invalid values fail at boot. An explicit `native.maxRequestBodySize` must be a
positive safe integer. Without it, Bun's ceiling is 128 MiB, or the largest route
body policy when that is higher. With it, the ceiling is the larger of that value
and the largest route body policy. A route can set `request.maxBodyBytes` directly or use `'upload'`
to take `MAX_UPLOAD_BYTES` as its total request limit. When `MAX_UPLOAD_BYTES`
is unset, it follows `MAX_REQUEST_BODY_BYTES` if configured and otherwise uses
5 MiB. Include multipart framing in the total. See [Uploads](MEDIA.md).

`createBodySizeLimitMiddleware(maxBytes)` keeps its JSON 413 contract, rejects excessive declared lengths early, and also counts actual UTF-8 bytes as the body is consumed. Missing or deceptive length headers do not bypass it. A request that the server framed by `Content-Length` within the limit is read by Bun's own `arrayBuffer()` on `json()`, `arrayBuffer()`, `text()` and `bytes()`, because Bun delivers no more than the declared length; `formData()`, `blob()`, `textStream()`, `body` and clones, chunked bodies and Requests built in process are counted chunk by chunk. On an untouched body, `json()` and `arrayBuffer()` can collect the bounded payload directly in memory. Allow for buffering and, for JSON, the parsed value too. Accessing `body` or cloning first selects the bounded streaming path. Read `body` incrementally when the entire payload should stay out of memory. Both paths preserve the original request identity, params, cookies, abort signal and byte limit. Normal `text`, `json`, `formData`, `arrayBuffer`, `blob`, `bytes`, `textStream`, direct `body` readers and guarded clones share that limit. `bodyUsed` and clone-after-consumption behavior follow the bounded body. Multiple guards preserve the strictest limit.

The guard owns that individual request's consumption methods/body getters; it does not modify global prototypes. Low-level callers should use the request's normal methods rather than calling Request prototype methods directly. Cloned bodies preserve params/cookies access; a clone is a Request copy, not a socket handle for server controls. Cookie access on a guarded clone shares the native cookie map. Framework CSRF and login parsing remain supported.

Bun may reject 400 (framing), 413 (body) and 431 (headers) before framework
dispatch. These responses use Bun's own body and cannot carry a Strata access
log entry or request ID. Use the access log at your ingress to observe them.
Bun can also terminate a chunked upload after dispatch when it exceeds
`maxRequestBodySize`. Bun owns that 413 response too. Strata records 413
for this abort and 499 for a disconnected client.

Strata's own 405 and 413 responses use the negotiated error representation. A
405 also carries `Allow`. API errors are JSON, views can render HTML and SCIM uses
its own error schema. JSON parsers accept JSON media types and can decode input
without an explicit Content-Type. A conflicting explicit type receives 415.

A request body over its route limit and within the native ceiling is answered by
the framework, whether its length was declared or it arrived chunked:

- The response is a 413 with `Connection: close`, and one access log entry with a
  request ID. Every non-SCIM framework 413 carries `code: "PAYLOAD_TOO_LARGE"`
  in JSON; SCIM routes answer with the RFC 7644 error shape.
- Over HTTP/1.1 the server closes the connection after the response and does not
  receive the rest of the body. A client still uploading can see the connection
  close; a reverse proxy must not reuse it, and may report its own error if it
  fails to read the response while it is still sending.
- A request with `Expect: 100-continue` and a declared length over the limit
  receives `100 Continue` from Bun, then the 413.
- A declared length over the native ceiling is refused by Bun before dispatch,
  with an empty body and no log entry. To control those responses, enforce the
  limit at ingress.

A Request that did not arrive on the server's socket (`server.fetch`,
`createInProcessHandler`, or route handlers called by another host) is always
counted as it is read, whatever `Content-Length` it declares.

Consume the request body before the handler returns. The framework releases an
unused or partially read body at response time. A handler that passes the
bounded request stream directly to `Response` transfers that stream, and an
overflow after response headers errors the stream. Validate required input
before business writes. Pass `request.signal` to cancellable work.

The server allows 9 seconds to produce response headers. Set
`createAppServer({ server: { requestDeadlineMs: 12000 } })` to change the default or
declare `request: { deadlineMs: 2000 }` in `kernel.route` for one route.
`deadlineMs: false` disables the application deadline. Idle connection policy
still applies and can be set with `request.idleTimeoutSeconds`. A deadline
returns 504, aborts work through `request.signal` and records elapsed time and
execution phase in the access log. An observed client disconnect is recorded
as 499. The application still tracks unfinished work so shutdown can drain it.
See [Lifecycle](LIFECYCLE.md).

Runtime tests cover real native/fallback requests, chunked overflow, multipart, cloned JSON, cancellation, TLS and typed WebSocket upgrades on the Bun version in `.bun-version`. Linux CI additionally exercises two servers sharing a reusePort socket; this is not a cross-platform promise. Public type fixtures run against packed/generated applications on the existing TypeScript matrix. See [Bun server configuration](https://bun.sh/docs/runtime/http/server) and [WebSockets](https://bun.sh/docs/runtime/http/websockets) for native behavior.

## Generated listener options and owned test addresses

`createAppServer({ server: { port, native } })` forwards the typed native options to the web server. For example, an owned local test passes `server: { native: { hostname: "127.0.0.1" } }` and requests paths against `server.url`; do not combine a numeric ephemeral port from an unspecified/wildcard listener with a guessed IPv4 authority. Different interfaces can host different services on the same numeric port. The native bind must reserve the exact address the client will contact. An existing listener on that exact address/port must cause admission failure, not a fallback request to another service.

Generated CLI startup accepts optional `HOST` as the TCP listen address and reports `server.url.origin`. It is independent of `APP_URL` and tenant-domain trust: binding to an interface never approves a request host. With `HOST` unset, `APP_ENV=local` or `development` listens on `127.0.0.1` ([why](BUILDING-APPS.md#the-development-error-page)) and every other environment listens as Bun does by default. Production can deliberately choose `HOST=0.0.0.0`; local owned fixtures choose `HOST=127.0.0.1`. Port, request composition and lifecycle ownership stay with the framework. See [Bun's typed listener configuration](https://bun.sh/docs/runtime/http/server).

## Health probe ownership and deadlines

Generated application routes use one application-owned health runtime. It shares dependency
checks between concurrent /health and /ready requests, and reuses their settled results
for one second. A slow or timed-out producer stays in its one in-flight slot until its
actual work settles; repeated probes cannot start overlapping producers.

The default response deadline is one second. Database and schema invocations receive the
probe's AbortSignal. Framework root SQL passes that signal to native pool acquisition,
so an expired queued probe cannot execute SQL after a connection becomes available.
Cancellation does not interrupt an already executing query. PostgreSQL ownership and pool
cleanup still follow the actual operation, including late native reservations.

Each runtime lazily creates at most one owned Redis client and reuses it across checks.
It closes that client during application stop rather than connecting and disconnecting
on every request. An explicitly supplied redisClient is borrowed and is never closed by
the health runtime. Custom owned adapters can be supplied through createRedisClient.

Application cancellation makes readiness unavailable synchronously, before HTTP transport
stop. This overrides cached healthy results. Teardown drains the real probe work before
releasing its resource and its database dependencies. A Redis close failure remains an
actual shutdown failure; a response deadline does not acknowledge disposal.

Existing response contracts remain:

- /health without pingOnHealth is liveness and does not ping dependencies.
- Dependency-checked /health returns 200 with ok when healthy, or 503 when degraded.
  Text mode emits only ok/degraded; JSON mode includes the existing check names.
- Optional schema checks apply to dependency-checked /health.
- /ready retains its database/Redis readiness contract and hides details outside debug mode.
- Probe responses use Cache-Control: no-store; internal result reuse is not HTTP caching.
- Cancelling one HTTP waiter does not cancel the shared probe used by another caller.

Low-level compositions can declare createHealthProbeBindings with their explicit
PersistenceInvocation and Redis URL, resolve HEALTH_PROBES_TOKEN during assembly, and
pass that value as createHealthRoutes' probes option. The resource uses the application's
cancellation signal and has its own stop, drain and close hooks. Its dependency on the
database manager keeps the pool owner alive through probe cleanup.

A standalone createHealthProbeRuntime exposes stop, drain and idempotent close methods.
Pass its probes value to createHealthRoutes and close the runtime with its owner.
createHealthRoutes without an explicit runtime registers its cleanup with the existing
HTTP cleanup capability when available; other standalone callers must await routes.close().
Lifecycle methods are not enumerated as routes.

Low-level timeoutMs accepts integers from 1 to 5000; intervalMs accepts integers from
1 to 60000. Both default to 1000. Schema and dynamic extra-data callbacks receive a
signal and share the same bounded/coalesced treatment. Forward that signal to any
additional acquisitions they start. Callbacks that ignore cancellation still remain owned
until they settle, and can delay shutdown completion. Optional extra-data failure omits
that metadata rather than exposing the error. A non-debug /ready does not evaluate extra
data, and text liveness never evaluates it.
