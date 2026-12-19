# Authentication and authorization

React apps use cookie sessions. Add `--api-tokens` for external clients. The
API-only starter uses opaque bearer tokens. Other guards, including JWT, are
available to applications through explicit framework configuration.

## Signing in

| Application               | Session login                              | Opaque token issuance      |
| ------------------------- | ------------------------------------------ | -------------------------- |
| React                     | `POST /login` or `POST /api/v1/auth/login` | Unavailable                |
| React with `--api-tokens` | `POST /login` or `POST /api/v1/auth/login` | `POST /api/v1/auth/tokens` |
| API only                  | Unavailable                                | `POST /api/v1/auth/login`  |

For anonymous or cookie-authenticated writes in a cookie-enabled app, first
fetch `GET /api/v1/auth/csrf`. Retain the CSRF cookie and send the returned value
in `X-CSRF-Token`. Send the calling origin in `Origin`. A bearer-only API
accepts JSON login and subsequent bearer writes without an Origin header or
CSRF cookie.

A successful cookie sign-in replaces the session presented by that browser,
including when switching accounts, and rotates the CSRF cookie. Other devices
keep their sessions. A failed sign-in retains the current session. Fetch a
fresh CSRF token before the next JSON write. Token issuance returns a separate
credential and leaves browser sessions alone. Each sign-in requires its own MFA
proof when MFA is enabled.

For local verification and password reset, use `MAIL_DRIVER=smtp` with a
development inbox such as Mailpit. The log driver redacts the links.

## Credential management

When requesting an opaque token, supply a descriptive `token_name` and an
optional `abilities` array. The default empty array grants access to routes
that declare `token: "identity"`. These routes may require an authenticated
account, such as `GET /api/v1/auth/me`. A protected application action declares
a named `ability` and applies its resource policy. The token must contain that
ability, the account must still hold it, and its policy must still allow the
action. Routes with neither declaration refuse opaque API tokens. OpenAPI
records this contract under `x-strata-token-access`. RLS scopes tokens with
abilities to the workspace that issued them. An identity-only token works
across approved hosts on identity routes, with zero workspace abilities.

Keep the plaintext token returned on issuance in the client's secret store.
The database holds its hash. The default expiry is 30 days and is configurable
through `API_TOKEN_DEFAULT_EXPIRY_DAYS`. Request a shorter lifetime with
`expires_in_days`. The response contains the actual `expires_at`.

Send `POST /api/v1/auth/credentials` with `{ "password": "…" }` to list
credentials. Cookie apps accept a fresh, session-bound confirmation in place
of the password. API-only projects require their bearer token and password.
Include a returned handle in `revoke` to revoke a device or token. RLS token
list entries include the issuing workspace for tokens with workspace abilities.

`POST /api/v1/auth/logout` ends the credential the guard authenticated. A
browser logout clears the current session cookie and rotates CSRF. A bearer
logout deletes that token from the registry, so another request with it is
unauthenticated. Requests that already completed admission may finish.

Use `PATCH /api/v1/auth/password` with `{ current_password, password }` or
`PATCH /api/v1/auth/email` with `{ current_password, email }`. These changes
advance the credential epoch and revoke all sessions and opaque tokens. An
email change clears verification and sends a new link when verification is
enabled. Only the name is mass assignable on the starter User model. Use
`workflows.register` with a validated `profile` object to commit extra app
attributes alongside the new account. Set `outcome: "detailed"` explicitly
when an API contract calls for the created account ID or a duplicate result.
A detailed registration may also request an identity-only token in the same
transaction through the `token` option.
The generated registration response remains neutral.

Every starter includes email verification and MFA enrollment. Public
registration requires `--registration` or `FEATURE_REGISTRATION=true`. After
provisioning an administrator, sign in and request a verification email with
`POST /api/v1/auth/verification-notification`. Follow the signed link before
enrolling MFA. The account receives elevated access only after both steps.

For API-only MFA, use the account token to request `GET /api/v1/auth/mfa`.
Submit `{ password, secret, code }` to `POST /api/v1/auth/mfa`. Save the
one-time recovery codes. Enrollment revokes prior credentials, so sign in
again with a fresh `mfa_code`. Browser sessions use password confirmation
before setup. Keep a working mail transport and the MFA encryption keys
available during account recovery.

## Named guards

`AuthManager` keeps a default guard (usually the cookie session) and extra named guards:

Each guard receives its declared capability options: `DatabaseTokenGuard` receives
its token resolver, `JwtGuard` receives its account directory and signing secret,
and `BasicAuthGuard` receives account lookup, credential verification and recovery
persistence. Generated `src/bootstrap/auth.ts` composes those dependencies;
a guard does not accept a container in place of those options.

Generated apps select guards in `src/config/auth.ts` and compose them in `src/bootstrap/auth.ts`. Register JWT explicitly with a directory and signing key when an integration requires it.

### Account services and workflows

`createAccountServices(options, config, directory)` from `@getstrata/bootstrap/auth/accounts`
returns the account capabilities the selected guards need, and only those. `session` exists
with the cookie guard, `flash` with server views, `workspace` with workspace grants, `oidc`
when OIDC is selected and `saml` when SAML is selected; the type of an unselected capability
is `never`, so callers need no non-null assertions. `services.accounts` is the one account
store (directory, email columns and the locked-account protocol), built from the directory
with the required token pepper: a missing or blank `TOKEN_HASH_PEPPER` fails at composition.
`defineAccountDirectory` requires `oneTimeTokenModel` (the model of `auth_one_time_tokens`)
and declares the optional schema the workflows use: `mfa`, `tenantColumn` and `passkeys`.
`options.mail` (the application's mail sender) and `options.dispatchPasswordReset` are
required; `defineApp` passes both.

`services.workflows` holds the account flows: password, token and browser sign-in, the MFA
challenge, browser SSO completion, registration, password reset, email verification, MFA
enrollment, password confirmation and credential management. Each returns a typed outcome
(for example `refused`, `denied`, `challenge` or `signed-in`) and owns credential admission,
the account lock, transactions, one-time tokens, security events and mail after commit.
Generated controllers only parse input, call a workflow and map its outcome to a JSON or
browser response, so a package update changes workflow behaviour without rewriting
application files. The building blocks the starter's passkey controller composes
(`withAccount`, `withPasswordAccount`, `authenticatePassword`, `checkSecondFactor`,
`persistSecondFactor`, `startSession`, `createApiToken`, `recordSuccess`) are part of the
same object.

Default role abilities are immutable declarations from
`@getstrata/core/auth/abilityCatalog`; the catalog has no process-wide state. Supply application-specific ability
resolution through the owning auth directory/guard and `CORE_ABILITY_CHECKER_TOKEN`;
register policies through that application's policy gate. One application's choices
must not change another application's authorization.

Opaque API tokens still store their own ability list on the `api_tokens` row.

On each request `AuthManager` reads the scheme of the `Authorization` header and tries only
the guards that declare that scheme in `schemes`, in registration order, with the guard
passed to the constructor last:

- `Bearer` tries the guards that declare `bearer` (the opaque token guard and the JWT guard). A guard that does not recognise the credential's shape passes it on: opaque tokens are not three dotted parts, so the JWT guard skips them, and the database token guard skips JWTs.
- `Basic` tries the guards that declare `basic`.
- With no `Authorization` header it tries the guards that declare the empty scheme `''` (cookie sessions). A guard that declares no `schemes` takes part only in this case.
- A header with any other scheme authenticates no one; it never falls back to the session.

Call `auth.use(name)` when a route must accept one registered guard only.

## CSRF

Cookie sessions need CSRF on POST, PUT, PATCH, and DELETE. HTML forms send `_token`. JSON with a cookie sends `x-csrf-token`. No other field or header is read: a token in any other form field (such as `_csrf`) is refused.

`Authorization: Bearer` and `Authorization: Basic` skip CSRF only after that guard actually authenticates. A garbage Bearer plus a session cookie is not CSRF-exempt. `tests/unit/csrf.test.ts` `failed Bearer header does not skip CSRF when credentialSource is null` is the Bearer header skip when `credentialSource` is null. `tests/unit/authGuard.test.ts` `failed bearer does not fall back to a session or guest guard` is failed Bearer not resolving a session or guest user. The generated security E2E `cookie login requires CSRF and rejects supplied invalid Bearer without downgrade` covers POST `/login`: without a token it is refused with 403, and with a valid token plus an invalid Bearer it is rejected with 401 and creates no session. Successful skip is `successful bearer or basic skips CSRF`.

The API group runs CSRF on mutating anonymous and session requests. `POST /api/v1/auth/login` needs `GET /api/v1/auth/csrf` first. That GET Set-Cookies the HttpOnly CSRF cookie and returns the same token in JSON. Send it as `x-csrf-token` (or form `_token`). Bearer and Basic skip CSRF only after that guard authenticates. After cookie login, JSON logout and other session POSTs still need the token. JavaScript cannot read the CSRF cookie.

CORS allowlists `X-CSRF-Token`. When it reflects a specific origin it also sends `Access-Control-Allow-Credentials`. That does not make cross-site cookie JSON work: the CSRF cookie is `SameSite=Lax`, so a different site cannot send it on fetch. If a mutating cookie request still includes `Origin` from another site, or omits `Origin`, CSRF middleware rejects it after the token check (`Cross-site cookie requests are not allowed.`). `GET /login` and `GET /api/v1/auth/csrf` do not require Origin. The IdP-shaped ACS e2e is same-origin fetch with `idpShapedHeaders()` Origin/Referer and HMAC RelayState, not a browser IdP POST. Cross-site SPAs stay on Bearer.

For an external webhook that authenticates its own requests, declare the
exemption on that route, for example
`kernel.route(handleWebhook, { surface: 'web', csrf: 'exempt' })`.
Verify the signature over the raw request body and enforce the provider's
replay checks before performing any work. The exemption bypasses CSRF only.
Generated Stripe, SCIM and SAML callback routes declare their own exemptions.
Matching a path does not disable CSRF. Never exempt cookie-authenticated actions.

A missing CSRF token on an API route is JSON 403, not a 500.

## Abilities

The starter rejects wildcard token requests. Issued abilities are bounded by current permissions.

When you register JWT explicitly, keep claims narrowly scoped. JwtGuard looks up the user and rejects a token whose `authVersion` is not the account's current `auth_version`, and any token for an account whose record lacks a valid status or epoch. The account record, not the token, supplies `role` and email verification state, so a demotion applies to existing JWTs immediately. Pass `abilities` (a role-to-abilities resolver, as the kernel's auth provider does) to narrow abilities claimed by a token to those the account's current role grants; a token can restrict its role's grants but never widen them. Opaque login tokens are stored with `[]`.

Use policies (`Policy` / `PolicyGate`) for resource authorization. That is not the same as a token ability.

### Route abilities, resource policies and administrators

JSON APIs can use `kernel.route(handler, { ability: "products:create" })` to require authentication and an ability. The default route surface is `api`.

A `Policy` decides before a record exists with `viewAny(user)` (may this user list products?) and `create(user)`, and for one loaded record with `view(user, product)`, `update(user, product)` and `delete(user, product)`. Every method denies until the policy overrides it.

- A route's `policy` option checks a record-less action, because the route runs before anything is loaded: `policy: { resource: "products", action: "viewAny" }` on a collection, `action: "create"` on a creation route. The record actions `view`, `update` and `delete` are refused there when the route is declared.
- For the rule “may this user change **this** product”, declare the lookup and `recordPolicy(policies, "products", "update")` with `kernel.bindModel()`. The kernel loads the record and awaits the policy before calling the controller. A missing record maps to 404 and `PolicyDeniedError` maps to HTTP 403.
  Browser forms allowed by a `surface: 'web'` route can submit without `If-Match`.
  API writes require it by default. A route may explicitly set `requireIfMatch`
  for its writes. GET and HEAD use the same authorization without a required
  precondition.
- An application action that needs no record, such as `exportAll(user)`, goes on a route through `routePolicy(policies, "products", "exportAll")` from `@getstrata/core/auth/policy`. It checks the resource and action against your policy map when the route is declared.

Custom record actions accept the user and model. A third `RecordPolicyContext`
argument gives the action the same scoped database session used by the loader
and controller. For example, a project policy can consult an active membership
in the current workspace:

```ts
class ProjectPolicy extends Policy {
	override viewAny(user: AuthUser | null) {
		return user !== null;
	}

	async archive(user: AuthUser | null, project: Project, { database }: RecordPolicyContext) {
		if (!user) return false;

		return (await this.visibleTo(user, database).where('id', project.get('id')).first()) !== null;
	}

	visibleTo(user: AuthUser, database: RecordPolicyContext['database']) {
		return database
			.model(Project)
			.query()
			.whereHas('memberships', (membership) =>
				membership.where('user_id', user.id).where('status', 'active'),
			);
	}
}

const policies = definePolicies({ projects: new ProjectPolicy() });

const findProject = (id: number, _request: Request, { database }: BusinessRequestPorts) =>
	database.model(Project).find(id);

const archive = kernel.bindModel(
	'id',
	findProject,
	{ ...recordPolicy(policies, 'projects', 'archive'), requireIfMatch: true },
	controller.archive,
	{ auth: 'required' },
);
```

The list controller can use `policies.projects.visibleTo(user, database)` before
pagination. This keeps the record membership test and the list constraint in the
same policy. Import `Policy`, `definePolicies` and `recordPolicy` from
`@getstrata/core/auth/policy`. Import `BusinessRequestPorts` and `RecordPolicyContext`
from `@getstrata/bootstrap/contracts`.

Opaque API tokens use `Authorization: Bearer …` by default. Set
`defineApp({ auth: { …, apiTokenScheme: 'Token' } })` to use `Authorization: Token …`.
Scheme names are case-insensitive. Session authentication, JWT and SCIM keep their
own credential formats.

For HTML admin screens limited to `users.is_admin`, use `kernel.route(handler, { surface: "web", auth: "verified", admin: true })`. This requires authentication, verified email when enabled, and global-admin admission. It does not check `products:create`. Use `{ surface: "web", auth: "verified", ability: "products:create" }` when staff share an ability catalog with the API.

The account `role` returned by `/api/v1/auth/me` is `admin` only after the account has both verified its email and completed MFA enrollment. An initial provisioned administrator who has not completed those steps receives `role: "member"`; this is intentional and prevents pre-verification/pre-MFA admin authority from being represented as active. The global-admin guard applies the same checks.

A public HTML catalog can use `{ surface: "web", auth: "public-read", allowAnonymous: true }`, JSON writes can combine `ability` and `policy`, and `/admin/products` can require `admin`. Grant JSON abilities separately from `is_admin`. More app-level guidance: [BUILDING-APPS.md](./BUILDING-APPS.md).

## Email verification and password confirm

Browser and API verification resends share the credential limiter. Both
`POST /email/verification-notification` and `POST /api/v1/auth/verification-notification`
require a current authenticated account. A verified account receives the normal
success response without another email. An exhausted budget returns HTTP 429.
Password reset requests and signed-link submissions have separate limits. The
reset request response is the same for known, unknown and inactive accounts,
including when account lookup, token preparation or delivery fails. Each running
app accepts up to `PASSWORD_RESET_MAX_PENDING` concurrent recovery tasks (32 by
default, 1 to 1024). It performs lookup and token writes in a fresh
application-owned execution, after the response, then sends mail after commit.
Accepted tasks drain during normal shutdown. When this capacity is full the
request is dropped: the client still gets the neutral response, the
`strata_password_reset_dropped_total` metric counts it, and a warning without
account data is logged at most once every 30 seconds. After a drop or an abrupt
exit, a user can submit a new request.

Password and MFA checks reserve attempts before verification. A successful
credential check releases its own reservations. The per-address-and-account
limit is `LOGIN_RATE_LIMIT_PER_WINDOW` (5 per 15 minutes by default in production,
100 per 60 seconds locally).
A single address can use ten times that budget across accounts, and an account
has five times that budget across addresses. These ceilings let users behind a
shared network sign in and limit distributed guessing without letting one address
spend the full account budget. Basic authentication and all generated login
types share the same counters. Recovery requests and link submissions debit
their own corresponding limits on every attempt. With Redis, each credential window is one
hash holding its count and a random window token, under keys that start with
`<APP_KEY_PREFIX>:credential-v3`; a release decrements only the window it was
reserved in. Credential throttling, like the rest of Strata, needs Redis 8.12 or
newer.

The framework service `requestAccountMail` checks the current account under a
row lock. Only the newest link for each account and purpose works, even when
requests overlap. Delivery runs after commit. A mail failure can require a
new request. Verification checks a keyed digest of the current email address
in the signed URL, so a link stops working once the account's email address
changes; the user then requests a new one.

Declare these requirements through `kernel.route(handler, options)`. Cookie apps with email verification enabled ship `/email/verify`, a one-time hashed token plus HMAC-signed link, and a resend form. Every generated app with email verification also gets `POST /api/v1/auth/verify-email`.

- Email verification is on unless `FEATURE_EMAIL_VERIFICATION=false`. While it is on, `{ surface: "web", auth: "verified" }` sends HTML users with `emailVerifiedAt: null` to `/email/verify`. Use `auth: "required"` for authenticated routes that admit unverified users.
- `GET /email/verify` renders the confirmation form. `POST /email/verify` consumes the one-time token and redirects to `/login`. It does not create a session. Generated JSON and HTML verification put purpose-scoped token consumption and the account update/immediate observers in one explicit selected-session transaction, including non-RLS apps. A database or observer failure rolls them back, leaving the original signed link retryable. Successful verification applies once; invalid/expired/wrong-purpose tokens get a JSON 403 or an HTML flash and redirect. The signed-route and CSRF checks still apply. External mail delivery and link-scanner behavior depend on deployment.
- Password reset updates the hash, advances `users.auth_version` (and sets `users.session_valid_after`), deletes `sessions` rows, and deletes `api_tokens` for that user. JWTs and signed or database cookie sessions issued under the previous epoch are refused. Generated JSON and HTML reset handlers validate the new password before consuming the signed one-time token. Token consumption, hash update and credential revocation use one selected-session transaction boundary; a database failure rolls them all back so the original link and credentials remain usable. Successful reset consumes the link once; replay cannot replace the password again. Signed-route and CSRF checks still apply.
- Sensitive HTML actions can require a fresh password-confirm cookie with `{ surface: "web", auth: "verified", passwordConfirm: true }`. MFA enroll requires that cookie.

SAML start issues a dedicated HttpOnly `saml_state` cookie (`__Host-saml_state` in production). RelayState uses a SAML-specific signing key distinct from OAuth state. ACS requires it to match that browser cookie before verifying the assertion. The cookie uses `SameSite=None; Secure` for cross-site IdP POSTs, so browser SAML login requires HTTPS even in development. ACS clears the cookie on success or rejection. Replay stores assertion IDs in `auth_saml_assertions` by default (SQL unique insert). Tests may use an in-memory store. Both drop IDs after one hour. ACS requires each matching bearer confirmation to expire within that hour, including the five-second clock allowance. ACS also checks `profile.issuer` against `SAML_IDP_ISSUER`. Signed responses are required in production (`SAML_WANT_RESPONSE_SIGNED=false` is rejected at boot). `SAML_IDP_ISSUER` is required. JIT is skipped when `FEATURE_REGISTRATION=false`. New users and SAML JIT use the established tenant from the explicit request ports. If the account already has MFA enrolled, ACS redirects to `/login/mfa` instead of creating a session.

Browser state lasts ten minutes, validates canonical encodings and rejects issuance more than sixty seconds in the future. OIDC PKCE encrypts the bound state, nonce and verifier together with issuance/expiry timestamps under a separate purpose key and fresh nonce. Production issue/read/clear helpers use the same host-only cookie names; a cookie under the unprefixed name is ignored. Pass the application’s OAuth options to `clearSamlStateCookie(options)` as well as issue/verify. The encrypted state is the only PKCE format read.

## Single-use MFA recovery codes

`completePasswordLogin` validates the submitted TOTP/recovery code against a user snapshot. When it returns `consumedRecoveryHash`, await `persistConsumedRecoveryHash` before creating a session/token or accepting the request. The persistence helper conditionally updates the exact validated recovery-code snapshot and requires one affected row. Stale, missing or inaccessible rows reject with `UnprocessableEntityError(422, "mfa_invalid")`; database failures propagate. The helper returns `Promise<void>`, so an awaited call fails closed without a boolean check.

Only the winning request may proceed. A competing request, including one using another code from a now-stale snapshot, must reload/authenticate again; the helper does not retry stale decisions. A rejected stale write cannot reintroduce previously consumed hashes. Hashes and plaintext recovery codes are never included in rejection details. Ordinary TOTP and non-MFA logins perform no recovery-code write. Basic authentication maps rejected claims to no authenticated user and uses the verified user identifier's RLS scope, restoring the caller's scope afterwards.

This is an atomic claim, not an atomic transaction with later credential creation or external effects. A failure after a successful claim may leave that code spent; do not restore it from an old snapshot. Custom callers keep the generated order: await the claim, then issue. TOTP replay prevention is enforced with `users.mfa_last_totp_step`; a previously accepted time step cannot be accepted again.

## Basic authentication within one HTTP request

In generated apps with bearer authentication, HTTP Basic is disabled by default. To enable it, set `AUTH_BASIC_ENABLED=true` and serve requests over HTTPS.

`AuthManager` reuses Basic credential resolution for the same native `Request` while its Authorization and `x-mfa-code` headers remain unchanged. Middleware and controller calls to `user`, `check`, `requireUser` or `resolveWithSource` therefore do not consume a recovery proof repeatedly. Concurrent lookups on that request share the in-flight resolution. A later HTTP request always authenticates again, even with identical headers; spent recovery codes remain rejected.

Results use weak Request keys rather than a credential/global-user cache. Changing either credential header, switching authorization schemes or registering a guard invalidates reuse. Infrastructure errors are not retained, and an older failed resolution cannot remove a newer credential result. Basic reuse does not apply to bearer or session credentials or to the auth-context lookup made without a `request`. Treat an admitted Basic principal as that request's authentication snapshot; this is not cross-request caching or a revocation bypass for later requests.

## MFA setup concurrency and unreceived responses

Generated `/account/mfa` uses a typed repository conditional write against the loaded MFA enabled/secret/recovery fields and `session_valid_after`. A competing change after that snapshot produces the standard 409 conflict before any recovery-code page is returned. The trusted security payload is encrypted/hashed explicitly before this repository write; set-based writes intentionally bypass per-model observers/casts. Extensions requiring audit effects should add them to this explicit transaction rather than assuming a model hook runs. Tenant identifier scoping, CSRF protection and password confirmation still apply.

The write and cookie/API-token/JWT revocation run in an explicit transaction, including non-RLS apps. A revocation failure rolls the setup back. A fresh deliberate replacement remains supported; this is optimistic state protection for stale writes, not an enrollment-version token tied to the earlier GET form or a distributed lock.

Only the winning committed response shows plaintext recovery codes. If that response is lost, do not replay or store those codes in plaintext: the old session is revoked, the configured authenticator can perform a fresh login, and fresh password confirmation allows deliberate replacement. A later GET does not recover previous codes. If the authenticator is also unavailable, a separate account-recovery policy is needed; this flow does not invent one.

## JWT issuance and revocation precision

Framework-signed JWTs retain millisecond issuance precision in the NumericDate `iat` claim. RFC 7519 permits fractional NumericDates. Revocation does not depend on it: the guard compares the token's `authVersion` with the account's epoch, so a revocation in the same millisecond as issuance still refuses the earlier token. Expiration uses integer seconds and the configured TTL. An integer `iat` is an equally valid NumericDate and is accepted.

This is wall-clock ordering, not a distributed logical revocation epoch: clock skew and two effects at the same millisecond remain operational boundaries. Consumers must accept valid fractional NumericDates. No authentication delay or custom claim is needed.

## Sessions table

Generated apps store sessions in PostgreSQL. Login rotates the same account's
session cookie. Logout deletes its row and clears the cookie. The defaults are
14 days absolute lifetime and two hours idle. Cookies use HttpOnly and SameSite=Lax
with Secure in production. `SESSION_COOKIE_NAME` overrides the default
`<APP_KEY_PREFIX>_session` name.

### Expired credential cleanup

Generated migration `0008_auth_credential_indexes` adds indexes for user lookup and expiry on each stored credential table the app installs. The prune task below relies on them, so apply the migrations before running the schedule.

Run `bun strata schedule:run` once per minute through your platform's scheduler (for example a cron entry or a scheduled container). The `auth-credential-prune` task is due every 15 minutes. Each run deletes at most 1,000 expired rows from each installed table of browser sessions, opaque API tokens and one-time auth tokens. Locked rows are left for a later run. A failed transaction leaves its rows eligible for retry, and tokens with no expiration are retained.

Generated RLS apps run this task through the command application's separately validated `OPERATIONS_DATABASE_URL`. Configure that connection on the scheduler host. HTTP processes and queue workers do not need access to it for this task.

## Authentication events

Generated apps emit structured outcomes for password and MFA login, Basic proofs, browser SSO completion and account claims, logout, signed account actions, MFA enrollment, and SCIM provisioning, email changes, suspension, reactivation, deletion and refused SCIM credentials. Denied global-admin checks use the same event path. Ordinary bearer and session reads use the normal request logs. Successful credential changes inside a transaction are recorded after commit.

`AuthEvents` sends a stable event name, outcome and optional mechanism to its injected logger. Framework events omit account IDs, emails, addresses, user agents, URLs, credentials and error details. A logging failure does not alter the auth result. To use a separate sink, pass a logger with `info` and `warn` as `authEventLogger` when booting the app.

## What not to copy from core

Use the components selected by your starter. Check these differences before adapting examples from core.

- `GuestGuard` for development headers only.
- The generic HMAC `SessionGuard`. The starter uses database-backed cookie sessions for HTML login.
- `MembershipService` and organization membership tables. Generated RLS apps use [workspace memberships](TENANCY.md) for access.
- Fixture table `api_token` (generated apps use `api_tokens`)

## Environment

| Variable                        | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SESSION_SECRET`                | Required for React flash messages or cookie authentication. Use at least 32 characters. API-only token apps use `CSRF_SECRET`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `JWT_SECRET`                    | HS256 key, 32+ characters. Never falls back to `SESSION_SECRET`; outside production an unset key is random per process                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `JWT_TTL_SECONDS`               | Default 3600                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `AUTH_DEV_HEADERS`              | `GuestGuard`: production (`isProductionEnv`, including staging) is always null. Local `AUTH_DEV_HEADERS=true` still reads request headers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Identity response headers       | Never set. `x-authenticated-user-id`, `x-tenant-id`, and `x-tenant-region` are not written on responses. CORS still allowlists `X-Authenticated-User-Id`, `X-Authenticated-User-Role`, and `X-Tenant-Id`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `TOKEN_HASH_PEPPER`             | Required in production for every app, 32+ characters: it keys API tokens, reset and verification tokens and MFA recovery codes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `API_TOKEN_DEFAULT_EXPIRY_DAYS` | Required in production when token auth is on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `FEATURE_MFA`                   | Cookie apps get `/login/mfa` and `/account/mfa`. Password login (HTML MFA, token, JWT, and Basic mint) goes through `completePasswordLogin` when the user is enrolled. Enrollment is optional. JwtGuard does not run TOTP on each request. MFA is on unless `FEATURE_MFA=false`, and while it is on the boot requires `KMS_ENCRYPTION_KEYRING`, even locally. `KMS_ENCRYPTION_KEYRING` version 2 writes authenticated `enc:v2:` envelopes with separate encryption and lookup keys, retaining identified decrypt keys across rotation. Plaintext MFA and v1 fallbacks are rejected in every environment. The CLI generates private per-app local keys; production keys are externally managed. See [rotation configuration](ENCRYPTION-ROTATION.md). Generated SAML ACS redirects enrolled users to `/login/mfa`. Generated `--oidc` uses the same MFA gate via `workflows.completeSsoLogin`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `FEATURE_EMAIL_VERIFICATION`    | On unless `false`. Kernel redirects plus generated verify pages / one-time JSON verify                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `FEATURE_REGISTRATION`          | `false` 404s HTML and JSON register routes and blocks SAML JIT                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `FEATURE_OAUTH`                 | Optional `--oauth-github` generates GitHub cookie login (`GET /auth/github`, callback, login link, JIT + MFA gate). GitHub uses PKCE (`S256`): the start route seals signed state and the code verifier in the AES-256-GCM encrypted HttpOnly `oauth_pkce` cookie (`sealOAuthPkceCookie()`; `__Host-oauth_pkce` in production). The callback reads it with `readOAuthPkceCookie()`, which binds the state to the browser, passes the verifier to `exchangeCode()` and clears the cookie on success or rejection; `GitHubOAuthProvider.getAuthorizationUrl()` throws. Optional `--oidc` generates OIDC cookie login (`GET /auth/oidc`, callback, AES-256-GCM encrypted `oidc_pkce` cookie; `__Host-oidc_pkce` in production). The login link is hidden unless `FEATURE_OAUTH=true` and `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` are set; the route is 404 until then. Call `createAuthorization()` and pass the handshake to `exchangeCode()`. `getAuthorizationUrl()` throws. Generated applications capture `APP_ENV` and `OIDC_ALLOW_PRIVATE` into the provider network policy. Outside production, loopback issuers work and other private hosts require the explicit private-host allowance. Production blocks private hosts. Direct `OidcProvider` construction defaults to production-safe networking; pass `networkPolicy: { production: false, allowPrivate: true }` only for an explicitly configured local provider. Each provider owns its discovery/JWKS caches; generated applications build one at boot (`authServices.oidc`). Discovery must declare exactly the configured issuer, and `exp`, `nbf` and the required `iat` allow sixty seconds of clock skew (`clockToleranceSeconds`). Browser SSO failures are JSON, without rendering the login page. `workflows.completeSsoLogin` trims and lowercases the email. Inbound OIDC ID tokens are RS256 via JWKS. App JWTs are HS256 (`signJwt`). Multi-valued `aud` requires `azp` equal to the client id. `at_hash` is verified when present; omitted `access_token` plus `at_hash` throws. GitHub OAuth always reads `/user/emails` and throws unless a verified address exists (unverified `profile.email` is ignored). |
| `FEATURE_SAML`                  | Real SP via optional peer `@node-saml/node-saml`. Routes `GET /auth/saml` and `POST /auth/saml/acs` 404 when the flag is off. Requires `SAML_IDP_ISSUER`. ACS compares assertion issuer. Signed responses default on; production boot rejects `SAML_WANT_RESPONSE_SIGNED=false`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

Production checks: [PRODUCTION.md](./PRODUCTION.md).

## Persisted account state

Generated user-backed apps include `0006_account_state.ts`, model/directory fields `is_active` and `auth_version`, and the serialized issuance/SCIM protocol below. The migration is a call to the factory:

```ts
import { createAccountStateMigration } from '@getstrata/core/auth/accountStateMigration';

export default createAccountStateMigration('0006_account_state', {
	sessions: true, // only when this app has the standard database-cookie sessions table
});
```

The factory adds non-null `users.is_active = true` and `users.auth_version = 0`; `{ sessions: true }` also adds `sessions.auth_version = 0`. Rows keep their other values and tenant policies. Without the option, a users-only/token/JWT schema needs no sessions table. Ordinary rollback refuses to remove security state; only the destructive development `migrate:fresh` drops it. Authentication performs no implicit DDL.

### Admission, issuance and revocation

`AuthUserRecord.is_active: boolean` and `auth_version: number` are required, for the built-in directory and custom ones alike. A custom directory's records are still checked at runtime: only `is_active === true` with an epoch that is a non-negative safe integer admits. A record without either value, or with a value of another type, fails closed on every path: JWT, signed and database cookie sessions and Basic authenticate no one, `completePasswordLogin` returns `{ ok: false, error: 'account_inactive' }`, and the cookie session store refuses to create a session (`UnauthorizedError`). The built-in directory reads such a row as an inactive account whose epoch, when itself invalid, is `-1` (no credential carries it), so every path denies it exactly as it denies a deactivated account: password sign-in reports `account_inactive` only once the password verifies (a wrong password reads as an unknown account), existing sessions, tokens and Basic credentials authenticate no one (401), SSO is denied, password reset stays neutral and sends nothing, passkey login treats it as unknown, and nothing is issued. No path answers with a server error. JWT and signed-session guards load current directory state and match the credential's `authVersion`; a credential without one is refused. `createSessionCookie(id, { authVersion, remember? }, options)` requires the epoch and writes the one signed-session format `v2.<id>.<issuedAt>.<ttlSeconds>.<authVersion>.<signature>`. The reader takes the lifetime from the signed payload, so `createSessionReader` needs only the cookie name and secret; a cookie in any other format is ignored and its holder signs in again. Database-cookie sessions compare their persisted version with the current account version. Every principal carries the required `AuthUser.isActive` and `authVersion`. The built-in guards project them from the account record; a custom guard, `resolveUserFromToken`, `verifyCredentials` and a cookie session `mapUser` must project them from live, trusted state (a token-carried status is not a live lookup). A principal without `isActive === true` and an epoch that is a non-negative safe integer is refused as an invalid credential on every path, including custom guard outcomes and the request-less `AuthManager` lookup of the installed auth context. The development header guard projects `isActive: true` and epoch `0`. Expiration remains enforced. The epoch is the only revocation readers compare; `session_valid_after` is still written but no guard reads it, so a timestamp-only custom write revokes nothing. Every security revocation must advance the epoch.

The account store's `runWithLockedAuthUser` reloads the account under identified-user bypass and an explicit transaction, using `lockForUpdate`. Password verification and cookie/API/JWT issuance, pending MFA completion, SSO issuance and password confirmation participate in this protocol. SSO rechecks the canonical email after locking; disabled browser SSO returns JSON 403. Password login (`withLoginAccount`) takes the same email lookup, password hash and locked read whether or not the email belongs to an account: a missing account locks an id no account uses, so response time does not reveal registered emails. SCIM locks the same tenant-scoped user row. Thus issuance either commits before suspension and is revoked by it, or reads the new state after suspension and refuses issuance. Already admitted requests are not cancelled globally. MFA configuration compares the admission epoch and a conditional snapshot so an old in-flight request cannot replace security state after a status transition.

`revokeUserSessions(sql, id)` increments the epoch and updates the timestamp watermark in one UPDATE, then deletes stored sessions and (by default) API tokens. It does not open a transaction: call inside the **same transaction/account lock** as status/password changes. Real deletion errors propagate and roll everything back. Optional missing Postgres credential tables are checked without aborting the transaction; concurrent DDL failures still propagate. Every call advances the epoch, so it requires the account-state migration. Custom issuers and custom revocation flows must follow the same protocol; raw `signJwt` does not acquire database locks.

### SSO sign-in to an unverified account

Every generated browser SSO provider hands over an address its identity provider verified:
OIDC requires `email_verified: true`, GitHub uses the verified primary address and the
configured SAML IdP's assertion is trusted. When that address belongs to an account whose
email was never verified, whoever registered it has not proved they own it, so the SSO user
takes the account over under the account lock: the password becomes an unknown random hash,
MFA enrollment and passkeys are removed, one-time tokens are deleted, the epoch advances and
sessions and API tokens are revoked, and `email_verified_at` is set. The claim is logged as
`auth.account-claim` with the provider's mechanism. A pre-registered password, session, token
or MFA factor of the earlier party therefore stops working, and an owner who registered the
address themselves signs in with SSO afterwards or resets the password. Accounts that SSO
creates just in time start verified.

### SCIM suspension and reactivation

The generated SCIM adapter accepts boolean `active` on create, PUT and PATCH. Creation defaults active; inactive creation issues no credentials. Missing status on an update retains the stored value. Each actual status transition (in either direction) persists status, increments the epoch and deletes old credentials atomically; repeating the same status leaves the epoch unchanged. Reactivation never resets the epoch or revives old credentials. Basic authentication may succeed with a fresh password/MFA proof after reactivation; old stored cookie/token/JWT and pending MFA proofs remain invalid. Changing the address through `userName` or `emails` clears `email_verified_at` and fences credentials the same way. Suspension retains the account; deletion remains a separate generated CRUD operation. App-specific retention, orders and business policy stay in the application.

`@getstrata/core/auth/pendingMfaCookie` owns the purpose-bound pending proof, canonical identity/version parsing, ten-minute expiry, signature and secure cookie flags. The account workflows delegate to it with the explicit application session secret. The MFA POST matches the signed epoch against the locked current account before accepting a code or issuing credentials. A password confirmation always carries the account epoch: `createPasswordConfirmCookie(id, authVersion, options)` requires a non-negative safe integer and writes the one format `v2.<id>.<confirmedAt>.<authVersion>.<signature>`. The official confirmation middleware matches it against the admitted principal's epoch, so an old confirmation cannot authorize a fresh post-reactivation session. A cookie without an epoch, with a stale one or in any other format is not a confirmation: the user confirms the password again. The HMAC is bound to the password-confirmation purpose, so a signed session cannot substitute for a confirmation. In production the web session store writes, reads and clears the session cookie only as `__Host-<name>`. A session cookie stored under the bare name is ignored, so its holder signs in again. The pending MFA proof is the ten-minute cookie `<APP_KEY_PREFIX>_mfa_pending` (`__Host-<APP_KEY_PREFIX>_mfa_pending` in production). A proof stored under any other name is ignored, so the user repeats the password step.

Shared request-cookie parsing treats malformed percent encoding as an absent credential rather than throwing URIError. Signed-session and password-confirmation readers reuse it. The starter binds password confirmation to the credential the guard authenticated. A fresh browser session or a different API token requires a fresh confirmation. Successful browser sign-in, including a separate MFA challenge, redirects to the sanitized path saved when authentication was required and clears that destination.

### Explicit cache privacy for authentication responses

Generated auth routes use `privateJsonResponse` from `@getstrata/core/http/response` for identity, credentials, CSRF and handled auth JSON responses. It preserves payloads, status and supplied headers/cookies, and sets `Cache-Control: private, no-store` even if a conflicting cache header was supplied. Ordinary `jsonResponse` does not set it.

Rendered auth pages explicitly select `renderer.namespace("auth", { headers: { "Cache-Control": "private, no-store" } })`. Namespace defaults are copied when the namespace is created; rendering remains explicit. Per-render headers override defaults with the same name, including replacing the complete Set-Cookie list. Other defaults survive and multiple cookies remain separate. Applications own their public/private page policy; no controller-name inference or global successful-response policy is introduced. Explicit redirects and arbitrary native responses keep the headers they set. The auth controllers are generated application code, so package updates do not change them; the workflows they call ship with `@getstrata/bootstrap`.

## JSON cookie account lifecycle

React apps expose JSON registration and password recovery alongside HTML forms. Registration (`POST /api/v1/auth/register`) returns neutral `{ ok: true }`, status 201, and does not sign in. Login sets the official session cookie. Fetch `GET /api/v1/auth/csrf`, retain its cookie and send `X-CSRF-Token` on every cookie-authenticated write. Use browser credentials for cookie requests. Authentication JSON responses are no-store.

After admission, password recovery gives the same response for an unknown account and a failed reset mail delivery. The API returns HTTP 200 with `{ ok: true }` and the browser redirects to `/forgot-password` with the usual flash message. Neither confirms delivery. The generated app sends mail after commit and logs `Password reset mail delivery failed` with allowlisted diagnostic codes. It does not retry automatically. Request a fresh link once mail service recovers. Throttling and transaction failures still propagate. Delivery runs within the request, so response times can still differ by account.

`POST /api/v1/auth/forgot-password` requests a signed reset URL. A JSON client
posts `{ password }` to `/api/v1/auth/reset-password` with the complete original
signed query on the link's origin. Verification uses
`POST /api/v1/auth/verify-email` in the same way. JSON endpoints in a combined
app also accept the signatures issued for their matching browser paths.
Opening a delivery link with GET leaves its token available for completion.
A verified workspace host is retained in the mail URL and the signature
binds the selected workspace. An unverified account can resend verification
through `POST /api/v1/auth/verification-notification`.

With MFA selected, a verified account can request a proposed
`{ secret, otpauth, proof }` from `GET /api/v1/auth/mfa`. A browser confirms the
current password with `POST /api/v1/auth/confirm-password`, retaining the
session-bound confirmation cookie. Recent enterprise sign-in supplies this
confirmation for accounts provisioned without a local password. Submit
`{ secret, proof, code }` to `POST /api/v1/auth/mfa`. A bearer-only app needs
`password` in the body. The proposal expires after ten minutes and is bound to
the account and its credential epoch. Enrollment uses the code once, revokes
older credentials and returns a replacement session or identity token and
one-time recovery codes.

An enrolled account's setup response shows its MFA status and number of
remaining recovery codes. Use `POST /api/v1/auth/mfa/management` with
`{ action: "regenerate" | "disable", code }` and a fresh account confirmation.
Bearer-only requests supply the password again. Both changes revoke current
credentials. Regeneration returns new recovery codes once. Platform
administrators must retain an enrolled factor. If the account holder loses the
authenticator and all recovery codes, an operator confirms their identity
through the application's account recovery procedure and runs
`bun strata auth:reset-mfa <account-email>`. This clears the old factor,
recovery codes and passkeys, and revokes existing credentials. RLS deployments
use the separately configured operations authority for this command.

React apps with cookie authentication also include forms and redirects for browser users. These routes and controllers are generated application code: package updates do not change them, and a newer starter's versions are a reference to compare with your own. The account workflows they call are package code.

### Explicit development header identities

Starters do not generate a header-only auth stack. An application that registers `GuestGuard` for development registers it on the published `AuthManager`, not a partial manager of its own, so `requireUser`, named guards and credential-source handling share the framework contract. Named/default `GuestGuard` resolutions retain `guest` source metadata; the name of a guard does not turn a header identity into a cookie, bearer or Basic credential. Persisted/custom session, bearer and Basic guards retain their source classification and ordering.

A non-null guest-source identity is a non-cookie development proof only when `AUTH_DEV_HEADERS` is exactly `true` and the environment is outside production/staging. Such resource writes do not need an account/CSRF endpoint. Anonymous requests, cookie sessions, disabled or malformed flags, forged source headers and production/staging guest contexts retain CSRF admission. This exemption does not authenticate an otherwise missing identity. `GuestGuard` itself continues to refuse production/staging, even when the dev flag is true.

Browser requests that carry identity headers across origins require a CORS preflight. Use an account or credential guard in production.
