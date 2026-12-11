# HTTP stack audit (area: http)

Scope: src/core/http, src/core/view, src/core/openapi, src/core/validation, src/core/contracts,
src/bootstrap HTTP assembly (httpKernel, httpPersistence, httpResponseComposition, route compiler
and builders, web/, health, metrics, rateLimit, cachedJson), the HTTP-related docs.

All proof scripts live in `/tmp/claude-0/s/584444167283/scratchpad/audit/http/`. Tests are run as
`cd /home/user/strata && /tmp/claude-0/s/584444167283/scratchpad/ci-env.sh bun test --isolate <abs path>`
(written `RUN <file>` below); plain scripts as `cd /home/user/strata && bun <abs path>`.
Outputs are trimmed to the relevant lines. The repository was not modified (`git status` clean).

---

### HTTP-01 Every wrapped route builds its own throttle: one Redis connection per route, and scaffolded routes are counted twice
- Severity: high   Category: performance
- Evidence: src/bootstrap/httpKernel.ts:305-351 (`group('api')` constructs a new throttle on every call), 358-374 (`wrap` calls `group` on every call), 376-382 (`wrapApi`); src/bootstrap/buildModuleRoutes.ts:36-38, 59-66 (the module builder applies its own `group('api')` around every module route as well); src/core/http/throttleMiddleware.ts:140-151 (each throttle owns a lazily created `RedisClient`), 234-243, 65-80 (key = namespace + prefix + hash(tenant, method, route template, identity), so both stacked throttles hit the same key); packages/strata-cli/src/scaffold/renderModule.ts:310-326 (scaffold uses `kernel.wrapApi` inside module routes); packages/strata-starter/src/auth/renderApiRoutes.ts:43,100,122,... (`kernel.wrap("api", ...)` inside module routes). Memory mode: src/core/http/memoryThrottleMiddleware.ts:30 creates a separate `BoundedThrottleStore` (10,000 buckets, src/core/runtime/boundedThrottleStore.ts:27) per wrapped route.
- Proof: `RUN throttleRedis.test.ts` (40 routes written like the starter, `RATE_LIMIT_PER_MINUTE=10`, Redis keys under `strata:audit:http:`):
  ```
  redis sockets owned by this process: before=0 after hitting 40 routes once=41
  after 1 request per route: 40 keys, counter values = 2
  next 9 requests to /r0 (limit 10/min, 1 already made): 200 200 200 200 429 429 429 429 429
  ```
- Impact: a process opens one Redis connection per API operation it serves (plus one per builder). 300 operations x 8 processes x 10 pods is 24,000 connections, past Redis' default `maxclients` (10,000) and far past the caps of hosted plans; when connects fail the throttle fails closed and every API route answers 503 (documented fail-closed), so this can become an outage. Every scaffolded or starter route is throttled at half the configured limit. In memory mode the total memory bound is routes x 10,000 buckets and each route is a separate limiter.
- Simplest fix: build one throttle per kernel/application (shared `RedisClient` from the application's Redis resource), make `group()` return memoized instances, and apply the api group in exactly one place (either the module builder or the per-route wrapper, not both). Not breaking for apps.
- Effort: M

### HTTP-02 Web module routes get no CSRF protection unless each handler picks a `wrapWeb*` wrapper
- Severity: high   Category: security
- Evidence: src/bootstrap/buildWebModuleRoutes.ts:41 (`kernel.composed(callback, 'web')`, no middleware group), compared with src/bootstrap/buildModuleRoutes.ts:38, 59-66 (API modules always get the api group with CSRF); src/bootstrap/httpKernel.ts:299-304 (CSRF lives only in the `web` group, and only when views are enabled), 533-539 `wrapAuthenticated`, 542-554 `wrapVerified`, 583-618 `wrapAbility`/`wrapPolicy` (no CSRF). The route inventory still labels these routes `['global','web']` (buildWebModuleRoutes.ts:25, 36). docs/BUILDING-APPS.md:275-276 only says "Cookie forms need CSRF protection".
- Proof: `FRONTEND_MODE=server-htmx RUN webCsrf.test.ts` (session-cookie user 1, cross-site Origin, no token):
  ```
  cross-site cookie POST /settings/plain -> 200 {"deletedFor":1}
  cross-site cookie POST /settings/authenticated -> 200 {"deletedFor":1}
  cross-site cookie POST /settings/policy-like -> 200 {"deletedFor":1}
  cross-site cookie POST /settings/web -> 403 <!doctype html> ...
  cross-site cookie POST /api/settings/authenticated -> 403 {"error":"Invalid or missing CSRF token."}
  ```
- Impact: in HTML apps a developer who uses a plain handler or the natural-looking `wrapAuthenticated`/`wrapPolicy`/`wrapAbility` for a browser POST ships a CSRF hole on a cookie-authenticated route (SameSite=Lax still allows top-level form POSTs from same-site subdomains and some flows). Secure-by-default holds for API modules but not web modules.
- Simplest fix: apply the web group (flash + CSRF) to every web module route in `buildWebModuleRoutes`, exactly as `buildModuleRoutes` applies the api group, and drop CSRF from the per-route `wrapWeb*` helpers. Breaking only for apps that relied on unprotected browser POSTs (document in UPGRADING).
- Effort: S

### HTTP-03 Generated production images run Bun in development mode, and the error boundary is the innermost middleware, so escaped errors render Bun's stack-trace page
- Severity: high   Category: security
- Evidence: src/bootstrap/httpResponseComposition.ts:90-113 (error middleware is last, so CORS, security headers, body limit, tracing, metrics, logging and request-id run outside it); src/core/http/middleware.ts:54-71 (`requestIdMiddleware` dereferences `response.headers` outside the boundary); src/bootstrap/application.ts:752-756 and src/bootstrap/web/server.ts:345-351 (no `development` value is set; `defineApp({ server: { native } })` can pass one, but neither the defaults nor generated apps do, so Bun uses `NODE_ENV !== 'production'`); packages/strata-starter/src/renderDocker.ts:146-148 (image sets `APP_ENV=production` only; nothing sets `NODE_ENV`).
- Proof: `RUN escape2.test.ts`:
  ```
  composed json: escaped the kernel -> TypeError: undefined is not an object (evaluating 'response.headers')
  public document: escaped the kernel -> TypeError: undefined is not an object (evaluating 'response.headers')
  ```
  Standalone server, `env -u NODE_ENV APP_ENV=production bun .../escapeServer.ts` versus `NODE_ENV=production`:
  ```
  NODE_ENV=(unset): status 500 text/html;charset=utf-8 csp=no bodyBytes=51823 sourcePathsInBody=5 /home/user/strata/src/core/http/middleware.ts /home/user/strata/src/core/logging/requestLoggingMiddleware.ts ...
  NODE_ENV=production: status 500 text/plain csp=no bodyBytes=21 sourcePathsInBody=0
  ```
- Impact: any error outside the boundary (a handler that returns no Response on one branch, a throwing logging/tracing/metrics step, an `onRequest` hook) gives the client a 50 KB page with stack frames and source paths, without security headers, in the generated production image. Development mode also changes HTML bundle serving (on-demand bundling, no minification).
- Simplest fix: default `development` to `!isProductionEnv(env)` (or `false` unless explicitly requested) in `defineApp`/`createWebServer`; move the error boundary to the outermost position (or add an outer last-resort boundary) and validate that handlers return a `Response`.
- Effort: S

### HTTP-04 Rate limiting runs after authentication and both persistence invocations, so throttled requests still cost database work
- Severity: high   Category: performance
- Evidence: src/bootstrap/httpKernel.ts:191-197 (`run`: response middleware, then persistence, then the handler); src/bootstrap/httpPersistence.ts:103-198 (metadata invocation: authenticate, memberships, tenant lookup), 221-282 (business invocation; under RLS it opens the tenant policy transaction); src/bootstrap/buildModuleRoutes.ts:59-66 (the api group, including the throttle, wraps the business handler, i.e. runs inside the business invocation).
- Proof: `RUN throttleOrder.test.ts` (limit 3/min, counting guard calls and invocations):
  ```
  statuses: 200 200 200 429 429 429 429 429 429 429
  auth lookups: 10, persistence invocations: 20 (for 7 throttled requests too)
  ```
- Impact: the limiter does not shield the database. A flood of requests that will be answered 429 still performs session/token lookup, membership and tenant queries and (RLS) a transaction each, so pool exhaustion happens at the same request rate as without a limiter.
- Simplest fix: add a cheap pre-authentication limiter keyed by client IP in the global response middleware (before persistence), and keep the per-user limiter after authentication. Not breaking.
- Effort: M

### HTTP-05 Route compilation is quadratic and runs two to four times at boot
- Severity: high   Category: performance
- Evidence: src/bootstrap/routeCompiler.ts:233-235 (for every path, `filter` over the whole inherited inventory), 317-321 (for every implicit HEAD, `inventory.some` over the whole inventory); recompilation of already compiled maps at src/bootstrap/application.ts:519-562 and 856-865 (`composeRouteMaps` twice in API mode), src/bootstrap/createSpaRoutes.ts:102-119 (`mergeSpaRoutes`) and createWebRoutes.ts:58-75 (`mergeWebRoutes`) (one more each).
- Proof: `RUN routeScale.test.ts` (each path has GET+POST):
  ```
  1000 paths (2000 ops): compileRoutePlan=54ms   buildModuleRoutes+wrapApi=66ms   two extra composeRouteMaps=432ms
  2000 paths (4000 ops): compileRoutePlan=88ms   buildModuleRoutes+wrapApi=105ms  two extra composeRouteMaps=1411ms
  4000 paths (8000 ops): compileRoutePlan=218ms  buildModuleRoutes+wrapApi=282ms  two extra composeRouteMaps=5532ms
  8000 paths (16000 ops): compileRoutePlan=1093ms buildModuleRoutes+wrapApi=1118ms two extra composeRouteMaps=25294ms
  ```
- Impact: startup, every `strata openapi:*` command and every test that boots the app pay seconds to tens of seconds for large route maps; this is a cliff for "very large" applications and slows rolling deploys.
- Simplest fix: index the inherited inventory by path once (`Map<path, RegisteredRoute[]>`) and track HEAD presence in a `Set`; compose already compiled plans without recompiling them. Not breaking.
- Effort: S

### HTTP-06 Generated OpenAPI guesses security, methods and responses instead of deriving them from the routes
- Severity: high   Category: DX
- Evidence: src/core/openapi/generator.ts:167-222 (`requiresBearerAuth` decides security from path names: any POST/PUT/PATCH/DELETE is "authenticated", any other GET is "public" unless under `/auth/`, `/users/me`, `/integrations/`, `/audit-logs`), 243-249 (a callable route `*` expands to GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS, TRACE), 224-233 (every operation lists the same 200/201/204/400/401/403/404/422, never 413/429/409/5xx); src/bootstrap/buildModuleRoutes.ts:53 (inventory middleware is always `['global','api']`, so the actual wrapper is not recorded); packages/strata-starter/src/renderDocumentation.ts:214 tells users that `openapi:check` proves the document matches the live route map.
- Proof: `RUN openapi.test.ts` and `RUN methods.test.ts`:
  ```
  GET /invoices: spec security="none" responses=200,201,204,400,401,403,404,422 | actual anonymous status=401
  GET /projects: spec security="none" ... | actual anonymous status=401
  POST /newsletter: spec security=[{"bearerAuth":[]}] ... | actual anonymous status=403   (CSRF, not documented)
  openapi /callable methods: get,head,post,put,delete,patch,options,trace   (server answers 404 for all but GET/HEAD)
  ```
- Impact: API consumers and generated SDKs get wrong authentication requirements, nonexistent operations and a meaningless response list; `openapi:check` passes while the contract is wrong.
- Simplest fix: record the effective policy on each composed handler (auth required, abilities, CSRF, throttle) the way identity/SCIM policies are already attached in ownedHttpRoute.ts, put it into the inventory, and generate security and 401/403/413/422/429 responses from it; emit only methods the server actually routes.
- Effort: M

### HTTP-07 An empty `X-Request-Id` header turns every kernel route into a 500; client request ids are trusted without bounds
- Severity: medium   Category: bug
- Evidence: src/core/http/requestMetaContext.ts:40-48 (`headers.get('x-request-id') ?? randomUUID()`: an empty string is kept), src/bootstrap/httpPersistence.ts:99-107 (used as `externalId`), src/core/runtime/executionContext.ts:132-136, 192-194 (`nonempty` throws).
- Proof: `RUN requestId.test.ts`:
  ```
  {"level":"error",...,"status":500,"error":"Execution identifiers and policies must be nonempty strings.","stack":"TypeError: ..."}
  no header      -> HTTP/1.1 200 OK
  empty header   -> HTTP/1.1 500 Internal Server Error
  8000-char id   -> HTTP/1.1 200 OK echoed length 8000
  ```
- Impact: anyone can produce 500s plus error-level logs with stacks at will (alert noise, SLO burn); arbitrary 8 KB ids flow into logs, traces and execution envelopes.
- Simplest fix: accept a client id only if it matches a bounded token pattern (for example `^[A-Za-z0-9._-]{1,128}$`, or only from trusted proxies), otherwise generate one.
- Effort: S

### HTTP-08 Login and register throttles use local defaults (100/min) when production is set only through `NODE_ENV`
- Severity: medium   Category: security
- Evidence: src/bootstrap/providers/config.ts:62-63 (`resolveLoginRateLimit({ APP_ENV: 'local', ...source })`), src/bootstrap/rateLimit.ts:58, 72-74 (production limits only when `APP_ENV !== 'local'`), versus src/core/runtime/appEnv.ts:15-23 (`isProductionEnv` also honours `NODE_ENV=production`).
- Proof: `bun .../loginLimit.ts`:
  ```
  {"NODE_ENV":"production"} isProductionEnv=true securityHeaders.production=true login={"maxAttempts":100,"decaySeconds":60} register={"maxAttempts":100,"decaySeconds":60}
  {"APP_ENV":"production"}  isProductionEnv=true ... login={"maxAttempts":5,"decaySeconds":900} register={"maxAttempts":10,"decaySeconds":60}
  ```
- Impact: a deployment that relies on `NODE_ENV=production` (common on PaaS) gets 1,500 password guesses per 15 minutes per IP+email instead of 5 while every other control treats it as production.
- Simplest fix: choose defaults with `isProductionEnv(source)`.
- Effort: S

### HTTP-09 Throttle buckets are per route and method, so "5 login attempts" and "120 requests/minute" multiply by the number of endpoints
- Severity: medium   Category: security
- Evidence: src/core/http/throttleMiddleware.ts:65-80 (method and route template in every key), src/core/http/loginThrottleMiddleware.ts:80-86, 116-126 (login key is IP+email inside the same per-route key); starter has several login endpoints (renderApiRoutes.ts:43,162,402 plus renderBrowserRoutes.ts:22,130).
- Proof: `RUN loginRoutes.test.ts` (production limit 5 per 900 s):
  ```
  /api/v1/auth/login: 401 401 401 401 401 429
  /api/v1/auth/token: 401 401 401 401 401 429
  /api/v1/auth/two-factor-challenge: 401 401 401 401 401 429
  password guesses that reached the handler: 15
  ```
- Impact: brute-force budgets are a multiple of the documented value; the global API limit is per route, so a client can make 120 x (number of routes) requests per minute.
- Simplest fix: key credential throttles by scope (`login`) plus identity, not by route; offer an optional per-client global bucket in addition to per-route buckets; document the semantics.
- Effort: S

### HTTP-10 The in-memory throttle fails closed for everyone once 10,000 identities are tracked; IPv6 addresses are not aggregated
- Severity: medium   Category: security
- Evidence: src/core/runtime/boundedThrottleStore.ts:27, 79-80 (returns `null` when full, never evicts a live bucket), src/core/http/memoryThrottleMiddleware.ts:61 (null -> 503), src/core/http/throttleMiddleware.ts:38-50 (identity is the full address).
- Proof: `RUN memoryThrottle.test.ts`:
  ```
  after 10,000 rotating IPv6 addresses in 39ms: new legitimate client gets 503 {"error":"Rate limiting is temporarily unavailable."}
  stats {"retainedBuckets":10000,"prunedOnLastConsume":0,"disposed":false}
  ```
- Impact: one host with an IPv6 /64 locks every new client out of a route for the window (memory mode, used when `REDIS_URL` is unset); in Redis mode the same rotation bypasses per-IP limits entirely.
- Simplest fix: aggregate IPv6 to /64 (configurable) in the identity; when the store is full, evict the oldest bucket or degrade to a coarser shared bucket instead of failing every new identity.
- Effort: S

### HTTP-11 Client IP trust has no trusted-proxy list or hop count (design gap)
- Severity: medium   Category: security
- Evidence: src/core/http/clientIp.ts:24-62 (with `TRUST_FORWARDED_FOR=true`, take the rightmost public hop, regardless of the socket peer); tenancy uses a separate `trustedProxyAddresses` mechanism (docs/PRODUCTION.md:94-95).
- Proof: `RUN clientIp.test.ts`:
  ```
  client 203.0.113.5 via CDN edge 104.16.0.1 then LB 10.0.0.2 -> 104.16.0.1
  client 198.51.100.9 via same edge                     -> 104.16.0.1
  one direct peer 203.0.113.66, limit 3, 10 requests with rotating X-Forwarded-For: 200 200 200 200 200 200 200 200 200 200
  ```
- Impact: behind a CDN plus load balancer all users of one edge share one bucket (mass 429s); a client that reaches the backend directly while the flag is on can spoof its identity and bypass limits and audit IPs.
- Simplest fix: one proxy-trust policy for the whole app (trusted peer CIDRs plus hop count), used by rate limiting, logging and tenancy alike; honour forwarded headers only when the socket peer is trusted.
- Effort: M

### HTTP-12 Callable routes: the compiler claims every method, the server routes only GET; a wrong method returns a 404 HTML page, never 405
- Severity: medium   Category: bug
- Evidence: src/bootstrap/routeCompiler.ts:105-107 (callable -> methods `['*']`), src/bootstrap/web/server.ts:177-190 (callable -> GET and OPTIONS only), 436 (unmatched method falls through to `missingHtmlResponse`).
- Proof: `RUN methods.test.ts`:
  ```
  inventory: * /callable, GET /map, HEAD /map
  GET /callable -> 200 application/json
  DELETE /callable -> 404 text/html; charset=utf-8 allow=null <!doctype html> ...
  DELETE /map -> 404 text/html; charset=utf-8 allow=null <!doctype html> ...
  ```
- Impact: API clients get an HTML 404 for a method mistake on a JSON route, duplicate checks treat the callable as owning all methods, and OpenAPI documents operations that do not exist (HTTP-06).
- Simplest fix: route a callable for all methods (or reject callables and require method maps); synthesize 405 with `Allow` for known paths, in the route's error format.
- Effort: S

### HTTP-13 Body limits are global only; the default upload policy cannot be reached; invalid limits are silently ignored
- Severity: medium   Category: DX
- Evidence: src/bootstrap/web/server.ts:306-311, 347 and src/bootstrap/application.ts:753 (one Bun `maxRequestBodySize` for the server), src/bootstrap/httpResponseComposition.ts:93 (one middleware limit for every route), src/core/http/uploads.ts:3, 24 (default upload limit 5 MiB), src/core/http/bodySizeLimitMiddleware.ts:94-108 (`MAX_REQUEST_BODY_BYTES=10MB` silently becomes 1 MiB).
- Proof: `RUN uploadLimit.test.ts`:
  ```
  upload 0.5 MiB (policy max 5 MiB): 200 {"size":524288}
  upload 2 MiB (policy max 5 MiB): 413
  upload 4 MiB (policy max 5 MiB): 413
  ```
- Impact: to accept one large upload route, every JSON route must accept the same large body; out of the box uploads fail at 1 MiB with Bun's empty 413 although the upload API says 5 MiB; typos in the limit go unnoticed.
- Simplest fix: per-route body limits (route metadata or a `wrapUpload(limit)` helper) with the transport ceiling set to the largest declared limit; make the defaults agree; validate `MAX_REQUEST_BODY_BYTES` like `MAX_UPLOAD_BYTES` (fail at boot).
- Effort: M

### HTTP-14 No request deadline: requests longer than Bun's 10 s idle timeout are reset without a response, and generated apps have no setting for it
- Severity: medium   Category: DX
- Evidence: src/bootstrap/application.ts:752-756 (only body size and hostname are set; `idleTimeout` can be passed through `defineApp({ server: { native } })`, documented only for `createWebServer` in docs/NATIVE-HTTP.md:3-14), src/bootstrap/web/server.ts (no per-request deadline or 503/504 path); no `idleTimeout`/timeout setting in templates or env (grep of packages/strata-starter, packages/strata-cli).
- Proof: `RUN slowHandler.test.ts` (handler sleeps 14 s):
  ```
  client after 12s: client error: ECONNRESET: The socket connection was closed unexpectedly.
  request signal aborted at 12s
  ```
- Impact: reports, exports and SSE streams that are quiet for 10 s die with a TCP reset instead of an HTTP error; behind a proxy this shows as 502s that are hard to attribute. There is also no framework deadline to bound a hung upstream call below the proxy timeout.
- Simplest fix: expose an `HTTP_IDLE_TIMEOUT_SECONDS` env setting read by `defineApp`, set it in generated apps, add an optional per-route deadline that aborts work and answers 503/504, and document heartbeats for streams.
- Effort: S

### HTTP-15 Eta templates are read from disk, checked and recompiled on every render
- Severity: medium   Category: performance
- Evidence: src/core/view/etaViewEngine.ts:59-75 (`new Eta({ views, autoTrim: false })`: Eta's `cache` defaults to `false`, node_modules/eta/dist/index.mjs:254; the `readFile` override re-runs `assertEtaHtmlSource` each time), src/bootstrap/providers/view.ts:83.
- Proof: `RUN viewCache.test.ts` (page template + layout):
  ```
  EtaViewEngine: 426us/render, template file reads during 2000 renders: 4000; same templates with Eta cache:true: 59us/render
  ```
- Impact: about 7x slower HTML rendering with synchronous file reads on the event loop for every page and include.
- Simplest fix: enable Eta's cache outside development (or cache the checked source per path) and run the source check once per template load.
- Effort: S

### HTTP-16 About 200 microseconds of framework overhead per request on an empty handler
- Severity: medium   Category: performance
- Evidence: src/bootstrap/httpPersistence.ts:103 and 218 (two persistence invocations per request), Response rebuilt at src/core/http/corsMiddleware.ts:110, securityHeadersMiddleware.ts:57, middleware.ts:66, csrfMiddleware.ts:54.
- Proof: `RUN overheadSplit.test.ts` and `RUN overhead.test.ts`:
  ```
  bare handler: 2us/request
  global response middleware (cors, headers, body limit, metrics, logging, request id, errors): 26us/request
  full kernel route (+ 2 persistence invocations, throttle, csrf): 180us/request   (232us on a rerun)
  one empty persistence invocation: 39us   (44us on a rerun)
  raw Bun route: 55667 req/s; framework api route (sqlite in-memory persistence, no queries in handler): 3676 req/s
  ```
- Impact: a ceiling of roughly 4,000-5,500 requests per second per core before any business work; cheap endpoints (health of sub-resources, autocomplete, polling) pay 15x the raw cost.
- Simplest fix: establish metadata and run the handler in one invocation where possible (or cache the auth/tenant snapshot per credential for a short TTL); mutate headers in place instead of cloning Response objects in each layer.
- Effort: M

### HTTP-17 Two public `parseFormBody` functions; the bootstrap one answers 500 on a stray `%` and ignores the content type
- Severity: medium   Category: bug
- Evidence: src/bootstrap/web/forms.ts:11-50 (hand-written urlencoded parsing with `decodeURIComponent` at 28-30; silent empty result for other types), exported from src/bootstrap/public-api.ts:126 and src/bootstrap/web/index.ts:5; src/core/http/parseFormBody.ts:26-40 (native `formData()`, 400 on wrong type).
- Proof: `bun .../forms.ts`:
  ```
  @getstrata/bootstrap parseFormBody: throws URIError -> HTTP 500 {"error":"Internal server error."}
  @getstrata/core parseFormBody: {"name":"100%","ok":"1"}
  bootstrap parseFormBody on JSON body: {"fields":{},"files":{}}
  ```
- Impact: a user typing "100%" in a form gets a 500 (with an error log); same name, different contract.
- Simplest fix: delete the bootstrap variant (or make it a thin adapter over the core parser). Breaking: remove the export, note in UPGRADING.
- Effort: S

### HTTP-18 Validation output is untyped and not coerced; two validators answer with different statuses and shapes
- Severity: medium   Category: DX
- Evidence: src/core/validation/rules.ts:104-134, 211-244 (integer rules accept numeric strings but the output keeps the string; output is `Record<string, unknown>`), src/core/http/validation.ts:127-145 (readers throw 400 with a flat message), packages/strata-cli/src/scaffold/renderModule.ts:108, 122 and makeRequest.ts:40 (generated code needs `as string` casts); OpenAPI request schemas are written separately from these rules.
- Proof: `bun .../validation2.ts`:
  ```
  validated output: {"quantity":"42","priority":"7"} typeof quantity = string
  rules.validateObject missing name: 422 {"error":"The given data was invalid.","details":{"name":["\"name\" is required."]}}
  http/validation readRequiredString missing name: 400 {"error":"\"name\" is required and must be a string."}
  malformed JSON body: 400 {"error":"Request body must be valid JSON."}
  ```
- Impact: handlers receive strings where the rule promised integers; clients see 400 or 422 for the same mistake depending on which helper a module used; schemas drift from OpenAPI.
- Simplest fix: one schema API whose result type is inferred from the rules and which coerces values it accepts, always 422 with `details`; generate OpenAPI request bodies from it.
- Effort: L

### HTTP-19 `HttpKernel` is a god class with 25 `wrap*` methods, duplicated variants and per-call middleware construction
- Severity: medium   Category: SOLID
- Evidence: src/bootstrap/httpKernel.ts (777 lines; public `wrap`, `wrapApi`, `wrapWeb`, `wrapWebGuest`, `wrapWebPublicRead`, `wrapWebAuthenticated`, `wrapWebAuthenticatedAllowUnverified`, `wrapWebVerified`, `wrapWebPasswordConfirm`, `wrapWebAbility`, `wrapWebGlobalAdmin`, `wrapAuthenticated`, `wrapVerified`, `wrapPublicRead`, `wrapGlobalAdmin`, `wrapAbility`, `wrapPolicy`, `wrapLogin`, `wrapSigned`, `wrapRegister`, `wrapIdentity`, `wrapPasswordConfirm`, `wrapRouteMap`, `wrapScim`, `wrapPublicDocument`); 432-438 and 449-455 (`wrapWebAuthenticated` and `wrapWebVerified` are identical); groups applied at module level and again per route (see HTTP-01); separate kernels created at src/bootstrap/application.ts:476, buildModuleRoutes.ts:36, buildWebModuleRoutes.ts:20, web/routing.ts:124-126.
- Proof: by reading (paths above); `grep -nE "^\s+(wrap[A-Za-z]*)(<|\()" src/bootstrap/httpKernel.ts` lists 25 public `wrap*` methods (lines 220-653) plus private `wrapWebAuth` and `wrapThrottle`.
- Impact: no obvious way to protect a route; JSON wrappers silently omit CSRF/throttle unless the module builder adds them (HTTP-02); every new policy multiplies methods (web x JSON x verified x ability).
- Simplest fix: one composable route builder (`route().auth({ verified }).can('x').throttle('login')`), groups applied once by the builder that knows the route kind, one kernel per application.
- Effort: L

### HTTP-20 Too many route-building paths with conflicting semantics
- Severity: medium   Category: simplicity
- Evidence: exported builders and helpers: `buildApplicationRoutes`, `buildModuleRoutes`, `buildWebModuleRoutes`, `createWebRoutes`, `mergeWebRoutes`, `createSpaRoutes`, `mergeSpaRoutes`, `compileRouteMap`, `composeRouteMaps`, `prefixRouteMap`, `createHealthRoutes`, `createMetricsRoutes`, `createWebServer`, `convertAppRoutesToBunRoutes` (src/bootstrap/public-api.ts, web/index.ts) plus core `applyMiddlewareToRoutes`, `wrapRouteHandler`, `mergeRouteMaps`, `resourceRoutes` and `kernel.wrapRouteMap`. `mergeRouteMaps` (src/core/http/route.ts:78-99) rejects any duplicate path, `composeRouteMaps` (src/bootstrap/routePlan.ts:23-26) merges methods; `prefixRouteMap` (src/bootstrap/prefixRouteMap.ts) drops the inventory and its OpenAPI metadata. Static files are served by three implementations (src/bootstrap/web/server.ts:372-391, createWebRoutes.ts:30-48, createSpaRoutes.ts:34-72). A second, unshipped application shell (`App` in src/bootstrap/app.ts with `createRoutes`, which imports the repository's `index.html`, src/bootstrap/createRoutes.ts:6) duplicates `defineApp`; `createDefaultMiddleware` (src/bootstrap/middleware.ts) and `createAuthMiddleware` (a second authentication path, src/core/http/authMiddleware.ts) are unused by the framework.
- Proof: `bun .../mergeMaps.ts`:
  ```
  core mergeRouteMaps(a, b): throws "Duplicate route path: /tasks"
  bootstrap composeRouteMaps(a, b): methods GET,POST
  getRouteInventory(mergeRouteMaps(...)): throws "Route map has not been compiled"
  getRouteInventory(prefixRouteMap('/api/', compiled)): throws "Route map has not been compiled"
  ```
- Impact: users cannot tell which path is canonical; the wrong helper silently loses OpenAPI metadata or rejects valid maps; three static-file paths behave differently.
- Simplest fix: one public route-composition API (`defineRoutes` / `composeRouteMaps` with prefix), one static-file handler, delete `App`/`createRoutes`, `mergeRouteMaps`, `prefixRouteMap`, `createDefaultMiddleware`. Breaking (exports removed).
- Effort: M

### HTTP-21 Product-specific paths and headers are hardcoded in framework core
- Severity: medium   Category: SOLID
- Evidence: src/core/http/csrfMiddleware.ts:41-47 (CSRF skipped for any path under `/scim/` or `/billing/webhooks/`), src/core/openapi/generator.ts:67-165 (descriptions for careers, kiosk, candidate-portal and hiring routes), 167-222 (path heuristics naming `/careers`, `/apply/login`, `/projects`, `/tasks`), src/core/http/contentNegotiation.ts:20 and src/bootstrap/createSpaRoutes.ts:40 (hardcoded `/api/` instead of the configured API prefix), src/core/http/corsMiddleware.ts:58-60 (development identity headers `X-Authenticated-User-Id/-Role`, `X-Tenant-Id` always allowed, also in production).
- Proof: by reading (paths above). Consequence shown in HTTP-06 (security guessed from these names).
- Impact: an application route that happens to live under `/scim/` or `/billing/webhooks/` loses CSRF silently; apps with a non-`/api/` prefix get HTML errors for API calls; leftover product names in the published package.
- Simplest fix: features register their own CSRF exemptions (route metadata `csrf: false` set by the SCIM/billing modules), API prefix comes from config, remove product tables, allow dev headers in CORS only when dev headers are enabled.
- Effort: S

### HTTP-22 Static assets bypass the response policy: no security headers, request id or cache validators
- Severity: low   Category: security
- Evidence: src/bootstrap/web/server.ts:372-391 (returns `new Response(file)` before any kernel middleware), 436 (fallback 404).
- Proof: `RUN assets.test.ts`:
  ```
  /api/ping -> 200 nosniff=nosniff csp=default-src 'none';  xfo=DENY reqid=yes
  /assets/app.css -> 200 nosniff=- csp=- xfo=- reqid=no cache-control=- etag=- last-modified=-
  /nope -> 404 nosniff=- csp=- xfo=- reqid=no cache-control=no-store
  /assets/%2e%2e/%2e%2e/etc/passwd -> 404
  ```
- Impact: no `nosniff`/CSP on served files (for example an SVG in `public/assets`), no caching or 304s, so every page view re-downloads assets unless a CDN is configured.
- Simplest fix: run asset responses through the security-header middleware and add `ETag`/`Last-Modified` and a configurable `Cache-Control` (immutable for fingerprinted files).
- Effort: S

### HTTP-23 CSRF cookie minted on every anonymous GET; tokens expire one hour after issue with no rolling refresh
- Severity: low   Category: performance
- Evidence: src/core/http/csrfMiddleware.ts:112-146 (safe methods issue a cookie when none is present, including API GETs), src/core/http/csrfToken.ts:11, 53-59, 63-74 (fixed 1 h TTL; an existing valid cookie is never refreshed).
- Proof: `RUN csrfCookieGet.test.ts`:
  ```
  GET /api/careers -> 200; set-cookie: strata_csrf=<token>; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600; cache-control: null
  3 anonymous GETs -> 3 distinct CSRF tokens minted
  ```
  Expiry: by reading csrfToken.ts:69-73 (a valid cookie is returned unchanged until it fails verification, then a new one is minted).
- Impact: public read APIs carry `Set-Cookie`, which shared caches refuse to store; a form opened late in the token's hour fails with 403 and loses the user's input; SPAs must re-fetch the token hourly.
- Simplest fix: issue the cookie only on HTML responses or the explicit CSRF endpoint; refresh the token when it is past half its TTL.
- Effort: S

### HTTP-24 `/health` is unthrottled and opens a new Redis connection plus two database invocations per request
- Severity: low   Category: performance
- Evidence: src/bootstrap/health.ts:46-63 (`checkRedis` creates and closes a client per call), src/bootstrap/application.ts:524-539 (health routes wrapped only with `wrapPublicDocument`: no throttle, no auth).
- Proof: by reading (paths above).
- Impact: anyone can drive Redis connection churn and database load through the readiness endpoint.
- Simplest fix: reuse the application's Redis client and cache the health result for a second or two.
- Effort: S

### HTTP-25 Any error carrying a `code` property is reported to clients as "Database operation failed."
- Severity: low   Category: DX
- Evidence: src/core/database/errors.ts:109-110 (`isPostgresError` = has `errno` or `code`), src/core/http/databaseError.ts:23, 42.
- Proof: `bun .../dbErr.ts`:
  ```
  ECONNREFUSED -> 500 {"error":"Database operation failed."}
  ENOENT -> 500 {"error":"Database operation failed."}
  ```
- Impact: outbound HTTP or filesystem failures are misreported as database failures, misleading clients and on-call.
- Simplest fix: use `isNativeDatabaseError` (errors.ts:200) or a driver-specific check for HTTP mapping; everything else is a plain 500.
- Effort: S

---

## Checked and sound
- Malformed JSON gives 400, a non-object body gives 422, both with the `{error, details?}` shape.
- Oversized headers and query strings: Bun answers 431 above 16 KB (`bigHeaders.ts`: 8 KB and 15 KB query 200; 17 KB, 64 KB and 1,024 KB query, a 64 KB header and 2,000 headers 431).
- Body size: Bun transport ceiling plus the framework's streaming guard; chunked bodies without `Content-Length` are bounded; CSRF/login body reads go through the guard.
- Slow bodies: Bun closes a trickled body within about 10-16 s (`slowBody.test.ts`, `slowBody1s.test.ts`), so slowloris bodies do not pin connections.
- Path traversal: `/assets` and SPA files use `assertUrlPathUnderRoot` (`/assets/%2e%2e/%2e%2e/etc/passwd` gives 404); view names reject dot segments.
- Error content inside the boundary: JSON 5xx messages are generic, foreign HttpError-like messages are replaced, web 5xx messages are hidden in production.
- Security headers on kernel routes: nosniff, `X-Frame-Options: DENY`, nonce CSP, COOP, Referrer-Policy, HSTS in production.
- CORS: explicit origins, production rejects `*`, credentials only for specific origins, `Vary: Origin` merged correctly.
- CSRF on API modules: token plus Origin check; Bearer/Basic exempt only after successful authentication.
- No method override, so no override-based CSRF bypass.
- Client disconnect aborts `request.signal`, and database work after the disconnect fails (`disconnect.test.ts`).
- Graceful shutdown (by reading src/bootstrap/web/server.ts:241-278, 477-508): new requests get 503 during shutdown, `server.stop(false)`, tracked handlers awaited, force phase.
- Route matching at scale: Bun's router, 10 vs 10,000 paths gave 39.5k vs 31.9k req/s; `createWebServer` with 10,000 paths takes 87 ms (`matchScale.test.ts`).
- Route conflicts: duplicate method/path and ambiguous parameter names are rejected at compile time; no silent shadowing.
- Redis throttle counter is an atomic INCR + PEXPIRE script with expiry repair, correct across processes (by reading throttleMiddleware.ts:56-63); store failure fails closed with 503 as documented.
- Streaming multipart parser bounds header and envelope sizes and the file size.

## Not checked
- Load behaviour of several processes sharing one Redis throttle under real traffic (logic checked by reading only).
- SIGTERM drain with real in-flight requests and streaming responses (lifecycle area).
- WebSocket upgrade paths and TLS options.
