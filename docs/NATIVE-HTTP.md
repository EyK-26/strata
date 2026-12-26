# HTTP behaviour and request limits

## Route methods

A route value is a method map (`{ GET, POST, ... }`), a bare handler, a static `Response` or a native Bun file, directory or HTML bundle. A bare handler serves `GET` and `HEAD` only. `OPTIONS` goes to CORS and every other method, including `TRACE` and extension methods such as `PROPFIND`, gets `405` with an `Allow` header, as on a method map; a method Bun does not know at all gets `501` from Bun before any route runs. Declare a method map to accept writes. A bare handler on a wildcard path (`/prefix/*`) is a fallback, such as a catch-all 404, and answers every method. A bare handler owns its path: it cannot be merged with a method map for the same path. The runtime inventory records both `GET` and `HEAD`. OpenAPI includes `GET` and any `HEAD` operation you explicitly declare or document. Only a `:` at the start of a segment names a parameter: `/files:batchGet/:id` has the one parameter `id`, as Bun routes it.

Bun serves native values itself, so module middleware, security headers and request budgets do not apply to them. An HTML bundle answers `GET` and `HEAD`; `OPTIONS` goes to CORS and `POST`, `PUT`, `DELETE`, `PATCH` and `TRACE` get `405`, in development and production alike. A file or a directory (on a `/prefix/*` path) answers every method. Route inventories list them that way. Passed straight to `Bun.serve` instead, a bare bundle follows Bun: `GET` and `HEAD` in development, every method in production.

## Unknown paths

The framework 404, for a path no route serves or a handler that returns `null`, is JSON (`{"error":"Not Found","code":"not_found"}`, `Cache-Control: no-store`) in an API-only application (`FRONTEND_MODE=api`), whatever the client accepts. With views enabled it is JSON for a request that prefers JSON (an `/api/` path, or `Accept: application/json` without `text/html`) and the HTML error page otherwise.

## Request identifiers and handler responses

An incoming `X-Request-Id` is a correlation hint. The framework accepts
one to 200 visible ASCII characters excluding double quotes and backslashes.
An absent or invalid value gets a generated UUID. The request ID middleware
echoes the selected value in the response.

A plain function in a route map returns a `Response` or `Promise<Response>`. If
it returns any other value, the framework logs the route template and
returns a neutral 500. Application error handling selects the route's error
format. Errors escaping the entire request pipeline use a neutral JSON 500.

Configure application hooks with `http` in `defineApplication`:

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

Use the HTTP hooks or a route's `middleware` option to extend requests, so that the
additions run with the route's access rules.

## Conditional requests

`FEATURE_ETAG` is on unless it is set to exactly `false`.

- A route's `cache` option derives a weak `ETag` from the
  complete serialized JSON. A cache miss serializes the payload once. Responses
  default to `Cache-Control: private, must-revalidate` and vary by `Authorization`
  and `X-Tenant-Id`. Application cache restrictions and existing `Vary` fields
  carry through to `304 Not Modified`.
- A route that binds a `model` handles a validator supplied by
  the response. A stable row-only view can set `etag: true` on the route
  to use the framework's strong row tag. Generated module views select this
  option for their fixed projections. The projection must produce stable bytes
  from the row, including across content negotiation variants. Use `etag: false`
  to leave conditional reads to the handler.
- A representation with loaded relationships, appends, computed fields or other request-dependent data can use the `cache` option or supply an `ETag`
  that covers the complete representation and its variants. A streaming view
  can provide its validator from its own metadata. The framework passes through
  the stream and can choose a bodyless 304 without reading it. Leave out the
  validator if there is no reliable version for that representation.

After lookup and authorization, conditional reads apply to `200 OK` responses
to GET and HEAD. HEAD and 304 responses carry no body. Redirects, partial
responses, and returned or thrown errors retain their normal handling.
A write that returns a model record on such a route (`etag: true`; a `resource()` whose
`show` sends the tag does so for `store` and `update`) sends the row's `ETag` too, so a
client can write again without reading first.

When a conditional read supplies both headers, `If-Match` is evaluated first.

Use the strong `ETag` from a row-only read for `If-Match` on bound updates and
deletes. When using separate read projections or composite representations,
expose a stable row-only view for editing clients. Its tag tracks the loaded
row data. The composite tag tracks the bytes or version of the composite
representation. Generated model-backed resource controllers can opt into the
row validator when their show method is bound with `etag: true`.

A write is checked whenever the client sends `If-Match`; without the header it
proceeds. Set `requireIfMatch: true` to demand it. `If-Match` uses strong comparison,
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
for conditional updates and deletes. Resolvers returning plain application objects must enforce atomicity in their
own storage operations.

With `FEATURE_ETAG=false`, the framework skips automatic validators and
precondition handling. Headers set by application handlers are retained.

## Request throttling

API routes, module routes included, apply the API limit once per request. The limit
is `RATE_LIMIT_PER_MINUTE` requests per API identity, HTTP method and registered route in each 60-second window: a positive
integer, 120 when unset. An invalid value stops the application at boot. A route receives
its throttle after authentication and tenant resolution, before business work starts.
Web routes and routes with an explicit `throttle` option
(`'login'`, `'register'` or a name in the `throttles` of `defineApplication`; see
[tenancy](TENANCY.md)) do not take the API limit.

The application owns the throttle store used by its kernels. With the memory
store, new API identities can share an overflow bucket after the ordinary
buckets fill. The default overflow allocation is 100 identities. Login,
registration and SCIM limits refuse requests when their stores have no
capacity. Set the generated memory store bound with `THROTTLE_MAX_BUCKETS`.

## Signed URLs

`temporarySignedUrl` and `hasValidSignature` from `@getstrata/framework/http` sign and check
same-origin paths with an expiry in whole seconds. Both take the signing key explicitly. A
missing, non-string or blank (whitespace-only) key throws a `TypeError`
(`Explicit signed URL secret is required.`) instead of signing or verifying with it.
The signature covers the path and
the sorted query, uses a key derived for this purpose, and is checked in constant
time. An expired, altered or unsigned URL fails verification.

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

Local storage treats percent signs literally and trims outer whitespace. Framework-managed assets use ETag, Last-Modified and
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

The body limit answers with a JSON 413, rejects excessive declared lengths early, and also counts actual UTF-8 bytes as the body is consumed. Missing or deceptive length headers do not bypass it. A request that the server framed by `Content-Length` within the limit is read by Bun's own `arrayBuffer()` on `json()`, `arrayBuffer()`, `text()` and `bytes()`, because Bun delivers no more than the declared length; `formData()`, `blob()`, `textStream()`, `body` and clones, chunked bodies and Requests built in process are counted chunk by chunk. On an untouched body, `json()` and `arrayBuffer()` can collect the bounded payload directly in memory. Allow for buffering and, for JSON, the parsed value too. Accessing `body` or cloning first selects the bounded streaming path. Read `body` incrementally when the entire payload should stay out of memory. Both paths preserve the original request identity, params, cookies, abort signal and byte limit. Normal `text`, `json`, `formData`, `arrayBuffer`, `blob`, `bytes`, `textStream`, direct `body` readers and guarded clones share that limit. `bodyUsed` and clone-after-consumption behavior follow the bounded body. Multiple guards preserve the strictest limit.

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
  request ID. Every non-SCIM framework 413 carries `code: "payload_too_large"`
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

A Request that did not arrive on the server's socket (a test harness or route handlers called by another host) is always
counted as it is read, whatever `Content-Length` it declares.

Consume the request body before the handler returns. The framework releases an
unused or partially read body at response time. A handler that passes the
bounded request stream directly to `Response` transfers that stream, and an
overflow after response headers errors the stream. Validate required input
before business writes. Pass `request.signal` to cancellable work.

The server allows 9 seconds to produce response headers. Declare
`request: { deadlineMs: 12000 }` on a route to change that for it.
`deadlineMs: false` disables the application deadline. Idle connection policy
still applies and can be set with `request.idleTimeoutSeconds`. A deadline
returns 504, aborts work through `request.signal` and records elapsed time and
execution phase in the access log. An observed client disconnect is recorded
as 499. The application still tracks unfinished work so shutdown can drain it.
See [Lifecycle](LIFECYCLE.md).

## Listen address and owned test addresses

`HOST` and `PORT` name the address the server binds. A test that starts a server on an
ephemeral port sets `HOST=127.0.0.1` and `PORT=0` and requests paths against `server.url`;
do not combine a numeric ephemeral port from an unspecified or wildcard listener with a
guessed IPv4 authority, because different interfaces can host different services on the same
numeric port. The bind must reserve the exact address the client will contact.

Generated CLI startup accepts optional `HOST` as the TCP listen address and reports `server.url.origin`. It is independent of `APP_URL` and tenant-domain trust: binding to an interface never approves a request host. With `HOST` unset, `APP_ENV=local` or `development` listens on `127.0.0.1` ([why](BUILDING-APPS.md#the-development-error-page)) and every other environment listens as Bun does by default. Production can deliberately choose `HOST=0.0.0.0`; local owned fixtures choose `HOST=127.0.0.1`. Port, request composition and lifecycle ownership stay with the framework. See [Bun's typed listener configuration](https://bun.sh/docs/runtime/http/server).

## Health probe ownership and deadlines

Generated application routes use one application-owned health runtime. It shares dependency
checks between concurrent /health and /ready requests, and reuses their settled results
for one second. A slow or timed-out producer stays in its one in-flight slot until its
actual work settles; repeated probes cannot start overlapping producers.

The default response deadline is one second. Database and schema invocations receive the
probe's AbortSignal. Framework root SQL passes that signal to native pool acquisition,
so an expired queued probe cannot execute SQL after a connection becomes available, and
[cancels a query the server is running](DATABASE-SESSIONS.md#statement-cancellation).
PostgreSQL ownership and pool cleanup still follow the actual operation, including late
native reservations.

The application uses one Redis client for these checks and closes it during application stop.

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
