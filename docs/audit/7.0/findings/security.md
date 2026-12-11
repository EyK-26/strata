# Security audit (area: security)

Scope: `src/core/auth`, `src/core/security`, `src/core/crypto`, `src/core/tenant`, `src/bootstrap/auth`,
`src/bootstrap/{tenantResolution,secretsGuard,membershipService}.ts`, `src/core/queue/queueHandoff.ts` (crypto
only), and the generated auth code in `packages/strata-starter/src/**` where it is the consumer that decides
real behaviour. Docs: AUTH.md, TENANCY.md, ENCRYPTION-ROTATION.md, PRODUCTION.md.

All proof scripts live in `/tmp/claude-0/s/584444167283/scratchpad/audit/security/` and import framework code
by absolute path. Run each one with `cd /tmp/claude-0/s/584444167283/scratchpad/audit/security && bun <file>`.
`rlsGucBypass.ts` needs `PGPASSWORD=pw createdb -h localhost -U postgres audit_security` first; it creates and
drops its own role and table. The database was dropped after the run. No Redis keys were used.

Counts: high 6, medium 13, low 6.

---

### SEC-01 An unset APP_ENV runs production as development: predictable secrets, guards skipped
- Severity: high   Category: security
- Evidence: src/core/runtime/appEnv.ts:20-34 (`APP_ENV` empty and `NODE_ENV` not `production` returns false);
  src/core/runtime/appKeyPrefix.ts:20-40 (`requireConfiguredSecret` falls back to `${APP_KEY_PREFIX}-dev-${kind}`);
  src/bootstrap/secretsGuard.ts:377-379 (all production checks return early). Bun does not set NODE_ENV. Only
  the generated Dockerfile sets `APP_ENV=production` (packages/strata-starter/src/renderDocker.ts:146).
  Users of the fallback: JWT (jwt.ts:28), TOKEN_HASH_PEPPER (tokenHash.ts:5), CSRF (csrfToken.ts:22), flash
  (flashSession.ts:23), OAuth state (oauthState.ts:27), session cookie (sessionCookie.ts:35), signed URLs
  (runtimeConfig.ts:106). `TENANT_DEV_HEADERS` and `AUTH_DEV_HEADERS` are also honoured whenever it is "not production".
- Proof: `bun secretsDefaults.ts`
  ```
  A isProductionEnv({})  -> false
  A assertProductionSecrets(bare) -> passes
  A JWT secret with nothing configured = "strata-dev-jwt-secret"
  A attacker-forged token verifies: true
  ```
- Impact: a deployment outside the generated Docker image (systemd, PaaS buildpack, `bun run start`) that leaves
  out APP_ENV boots with publicly known keys. Anyone can mint JWTs, API-token hashes and CSRF tokens. PRODUCTION.md:29
  does say to set APP_ENV, but forgetting it fails open.
- Simplest fix: fail closed. Treat an empty APP_ENV as production, or refuse to boot without an explicit APP_ENV.
  Remove the name-derived dev secrets: generate a random per-process secret in development, or require `.env`.
  Breaking (local setups must set APP_ENV=local, which the generated .env.example already does).
- Effort: S

### SEC-02 Password reset, email verification and MFA crash in production cookie apps (TOKEN_HASH_PEPPER)
- Severity: high   Category: bug / security
- Evidence: one-time tokens and recovery codes hash with the API-token pepper: oneTimeToken.ts:14-22,
  recoveryCodes.ts:165-171 -> tokenHash.ts:5-10 (`requireConfiguredSecret(['TOKEN_HASH_PEPPER'])`, read from
  `process.env` at call time). The boot guard requires the pepper only when API tokens are on
  (secretsGuard.ts:66-72, 133-145, 391-393). The generated `.env.example` writes it only for token apps
  (renderEnvironment.ts:215-218), and so does the generated production checklist (renderDocumentation.ts:465).
  Cookie apps issue reset and verification mail through `generateOneTimeToken` (renderWorkflows.ts:66-73).
- Proof: `env -u TOKEN_HASH_PEPPER bun pepperGap.ts`
  ```
  boot guard: passes (no TOKEN_HASH_PEPPER required)
  forgot-password generateOneTimeToken() -> THROWS: TOKEN_HASH_PEPPER must be set outside development. ...
  MFA enrollment hashRecoveryCode() -> THROWS: ...
  MFA login with a wrong TOTP (falls through to recovery codes) -> THROWS: ...
  ```
- Impact: every cookie-only generated app deployed as documented returns 500 on forgot-password, email
  verification, MFA enrollment and any wrong MFA code. The secret is also read from ambient `process.env`,
  unlike the rest of auth, which captures its environment at composition.
- Simplest fix: inject one "credential hashing key" into the auth composition (as with the session secret).
  Require it at boot whenever users, MFA or signed account mail are enabled, and emit it in `.env.example` and the
  checklist. Better still, use a separate key per purpose (see SEC-12).
- Effort: S

### SEC-03 Tenant resolution parses principal ids with parseInt; non-numeric principals fall to the guest tenant
- Severity: high   Category: security
- Evidence: src/core/tenant/tenantMiddleware.ts:47-50 (`Number.parseInt(String(user.id), 10)`); when that fails the
  authenticated request continues down the guest path at 91-115 (Host tenant, dev-header tenant or tenant 1).
  The contract allows string ids: `AuthUser.id: string | number`, and validatedAuthOutcome accepts any non-empty
  string (authOutcome.ts:90-99). accessControl.ts:132-140 uses strict `Number()` for the same job.
- Proof: `bun tenantNonNumericUser.ts`
  ```
  user "9f1c2d4e-...": { id: 9, slug: "victim-tenant" } userTenantId( [ 9 ] )
  user "42abc":        { id: 9, slug: "victim-tenant" } userTenantId( [ 42 ] )
  user "c0ffee00-...": { id: 1, slug: "default" } userTenantId( [] )  <- guest path, default tenant
  prod, "c0ffee00-..." on Host victim.example: { id: 9, slug: "victim-tenant" } <- Host picks the tenant
  ```
- Impact: an app with UUID or string principals (a custom token resolver, ApiTokenGuard, SSO subject ids) acts
  for the wrong tenant. A UUID that starts with digits takes numeric user N's tenant. Any other UUID takes the
  tenant named by the Host header.
- Simplest fix: an authenticated principal must resolve to a tenant or be rejected (403), never downgraded to
  guest. Pass the id unchanged to `userTenantId` (let it be `string | number`), or require a canonical
  `^[1-9]\d*$` id and throw otherwise. Use one shared `resolveUserId`.
- Effort: S

### SEC-04 Column tenancy (SQLite, MySQL, Postgres without RLS) has no enforcement at all (design gap)
- Severity: high   Category: security (design gap)
- Evidence: docs/TENANCY.md:219 ("Application resource queries must constrain their tenant column ... for example
  `Note.query().where({ tenant_id: currentTenantId() })`"). `grep -rn "tenant_id\|currentTenantId\|globalScope"
  src/core/database` returns nothing, so the ORM has no tenant scope or global-scope hook. TENANCY.md:8 recommends
  column mode for SQLite and MySQL.
- Proof: by reading (paths above). The grep was run and printed no matches.
- Impact: in a large multi-tenant MySQL app, every query, relation load, count, update and delete must add the
  predicate by hand. One omission leaks or overwrites another tenant's rows, and nothing fails closed (a missing
  context just yields an unscoped query).
- Simplest fix: add a model option (`tenantScoped: true` or a `tenant_id` column convention). It injects
  `tenant_id = currentTenantId()` into reads and bulk writes, fills it on insert, and throws when no tenant
  context exists. Provide an explicit `withoutTenantScope()` escape hatch for system code.
- Effort: L

### SEC-05 Brute-force limits multiply per route and tenant; Basic auth and MFA bypass the login throttle
- Severity: high   Category: security
- Evidence:
  - The login throttle key is `(tenant, method, routeTemplate, [IP, email])`: loginThrottleMiddleware.ts:80-86,
    118-126 -> throttleMiddleware.ts:65-79. Accounts are global (users.email is UNIQUE: renderMigrations.ts:96),
    but every login route (`/login`, `/api/v1/auth/login`, `/api/auth/token`) and every tenant host gets its own
    bucket.
  - Every token or JWT app enables Basic auth (featurePlan.ts:245-247). BasicAuthGuard (basicAuthGuard.ts:92-189)
    verifies the password and `x-mfa-code` on any API route. The only limit there is the general API throttle:
    120/min per IP and per route (httpKernel.ts:305-350, the same key function).
  - No per-account failure counter or lockout exists, and none for MFA codes (passwordLogin.ts:241-275,
    pendingMfaCookie.ts is reusable for 10 minutes).
- Proof: `bun loginThrottleBuckets.ts`
  ```
  password checks admitted per bucket: { "/login tenant 1": 5, ... "/api/auth/token tenant 3": 5 }
  total password guesses for victim@example.com from one IP in one window: 45 (limit configured: 5)
  ```
  The Basic path was traced by reading (paths above).
- Impact: credential stuffing and password spraying at well over the configured rate. With a known password, the
  6-digit TOTP can be brute-forced through Basic at 120 requests/min per route per IP (3 codes per request with the
  ±1 window), so MFA does not hold against a determined attacker.
- Simplest fix: key login throttling on the account (normalized email) across all routes and tenants, plus an IP
  bucket. Count failures, not all attempts. Add a per-account MFA failure counter with backoff or lockout. Put
  Basic verification behind the same account limiter, or make Basic opt-in rather than automatic for token and
  JWT apps. Breaking (Basic default).
- Effort: M

### SEC-06 The production guard accepts weak, published, reused or empty keys
- Severity: high   Category: security
- Evidence:
  - Placeholder detection only matches `/change-me/` (secretsGuard.ts:32). The generated `.env.example` MFA key is
    `0123456789abcdef...` with no "change-me" (renderEnvironment.ts:226-228). KMS is checked for presence only
    (secretsGuard.ts:158-166).
  - Length is checked only for SESSION_SECRET, and only in views mode (secretsGuard.ts:103-111, 397-399). No
    minimum applies to JWT_SECRET (an HS256 key), TOKEN_HASH_PEPPER, SIGNED_URL_SECRET or OAUTH_STATE_SECRET.
  - JWT_SECRET silently falls back to SESSION_SECRET in production (application.ts:382, jwt.ts:28). AUTH.md:152
    says it "must be set" outside development.
  - Signed-URL primitives accept an empty key: `secret ?? missing` passes `''` (signedUrl.ts:39-43, 155).
    application.ts:383-384 yields `''` for token or JWT apps without SIGNED_URL_SECRET, and runtimeConfig.ts:103
    keeps it because `''` is not nullish. `kernel.wrapSigned` rejects an empty key (httpKernel.ts:641), so the
    generated routes fail closed, but direct users of `createValidateSignatureMiddleware` / `hasValidSignature`
    do not.
- Proof: `bun secretsDefaults.ts`, `bun shortSecrets.ts`, `bun emptySigningKey.ts`
  ```
  B prod JWT secret without JWT_SECRET -> reuses SESSION_SECRET
  C assertProductionSecrets(JWT_SECRET=secret) -> passes
  D assertProductionSecrets(published example KMS key) -> passes
  FRONTEND_MODE=api (SPA cookie sessions), SESSION_SECRET=abc -> passes
  token auth, TOKEN_HASH_PEPPER=x, SIGNED_URL_SECRET=x, OAUTH_STATE_SECRET=x, FEATURE_OAUTH -> passes
  config.signatureSecret = ""
  attacker-forged URL accepted by the app key? true
  ```
- Impact: a short HS256 secret can be cracked offline from any issued JWT, which lets an attacker forge tokens
  for any user. Copying `.env.example` to production encrypts every MFA secret with a key published in the
  framework source. One leaked SESSION_SECRET also compromises JWTs.
- Simplest fix: require at least 32 bytes for every HMAC key and exactly 32 random bytes for KMS keys. Keep a
  denylist of every value the generator emits, not a "change-me" pattern. Require JWT_SECRET explicitly when JWT
  is enabled. Make `missingSignedUrlSecret` reject empty strings. Breaking (stricter boot).
- Effort: S

### SEC-07 RLS isolation can be lifted by any SQL the runtime role runs (set_config of app.bypass_rls)
- Severity: medium   Category: security (defence in depth)
- Evidence: the policies trust `current_setting('app.bypass_rls' | 'app.tenant_id' | 'app.bypass_identifier')`
  (enableTenantRls.ts:9-55). These custom GUCs can be set by any role, including the NOBYPASSRLS `strata_app`
  role (postgresAppRole.ts:297-301). The framework itself sets them with plain `set_config`
  (scopedDatabasePolicy.ts:87-101).
- Proof: `bun rlsGucBypass.ts` (restricted role, FORCE RLS)
  ```
  app role { rolsuper: false, rolbypassrls: false }
  tenant 1 scope sees: [ "tenant-1-secret" ]
  after app-role set_config(app.bypass_rls) sees: [ "tenant-1-secret", "tenant-2-secret" ]
  ```
- Impact: RLS is meant to contain application bugs. A single SQL injection, or a raw `execute()` with an
  attacker-influenced fragment, can switch tenant or bypass RLS in one statement, so RLS gives no protection
  against the main threat it exists for.
- Simplest fix: make the bypass a privilege rather than a value. Run bypass work as a separate role
  (`SET LOCAL ROLE strata_admin`, granted to the app role, with the RLS policy checking `current_user`), or set the
  tenant through a SECURITY DEFINER function that checks an HMAC-signed tenant token the app role cannot forge.
  At minimum, remove `app.bypass_rls` from the request pool.
- Effort: M

### SEC-08 membershipScope helpers allow everything when no principal is established
- Severity: medium   Category: security
- Evidence: membershipScope.ts:96-108 (`resolveOrganizationScope` returns null, meaning unscoped, when
  `currentAuthUser()` is null); 124-142 (`appendOrganizationScope` then returns the filter unchanged); 204-216
  (`assertOrganizationReadable` returns early for anonymous). Compare membershipServiceImplementation.ts:30-32 and
  51-53, which deny anonymous callers. These helpers are root exports (public-api.ts:218-225).
- Proof: `bun membershipScopeAnon.ts`
  ```
  anonymous appendOrganizationScope({status:"open"}) = { status: "open" }
  anonymous scopedOrganizationIds() = null
  anonymous assertOrganizationReadable(999): no throw
  MembershipService.filterAccessibleOrganizationIds([1,2], null) = []
  MembershipService.requireOrgAccess(anon) -> ForbiddenError Authentication required.
  ```
- Impact: a route that forgot `requireAuth`, a public route, or a job or listener with no auth context reads every
  organization's rows. The fail-open default is the opposite of the service's own contract.
- Simplest fix: anonymous callers get the empty scope (`[-1]`) and `assertOrganizationReadable` throws. Only
  `isGlobalAdmin` returns null.
- Effort: S

### SEC-09 bcrypt runs inside the locked account transaction (on SQLite, inside the global write lock)
- Severity: medium   Category: performance / availability
- Evidence: generated login runs `withLoginAccount -> runWithLockedAuthUser`, which opens a transaction and takes
  `SELECT ... FOR UPDATE` (renderAuth.ts:144-152, 206-212; renderWorkflows.ts:23-24, 58-60;
  accountWorkflows.ts:51-75). Inside that, `authenticatePasswordAccount` runs bcrypt (accountWorkflows.ts:92) at
  cost 12 (password.ts:1). SQLite transactions are `BEGIN IMMEDIATE` (rawSqlite.ts:164).
- Proof: `bun bcrypt72.ts` gives `verify ms 334` (one bcrypt verification). The lock path is traced by reading
  (paths above).
- Impact: each login attempt for an existing email holds a pool connection and a row lock for about 330 ms. Under
  credential stuffing (5 attempts per IP per email, see SEC-05), a handful of IPs exhausts the pool. On SQLite every
  login blocks all writes in the app for about 330 ms, so throughput is capped at about 3 logins/s.
- Simplest fix: verify the password before taking the lock. Then lock, re-read the row and check that
  `auth_version`, `is_active` and the password hash are unchanged before issuing the credential.
- Effort: S

### SEC-10 Bearer logout does not revoke the opaque token, and there is no revocation endpoint
- Severity: medium   Category: security
- Evidence: generated `POST /api/v1/auth/logout` (`logoutBearer`, renderApiRoutes.ts:216-236) only signs out a
  cookie session when one exists. It never deletes the presented `api_tokens` row; the second variant at 452-468 is
  cookie-only. No generated route deletes or lists tokens (grep for `api_tokens` and `revoke` in
  packages/strata-starter/src finds only password-reset/MFA/SCIM revocation). AUTH.md:14 rates opaque tokens
  "Revoke? Yes".
- Proof: by reading (paths above).
- Impact: SPA and mobile clients that log out keep a bearer token valid for API_TOKEN_DEFAULT_EXPIRY_DAYS (30 in
  `.env.example`). A stolen token survives logout.
- Simplest fix: the logout handler deletes the authenticated token (`user.tokenId` is already projected,
  renderAuth.ts:62). Add `GET/DELETE /api/v1/auth/tokens` for self-service revocation.
- Effort: S

### SEC-11 Opaque-token abilities are not narrowed to the current role (JwtGuard does narrow)
- Severity: medium   Category: security / SOLID (inconsistent contracts)
- Evidence: jwtGuard.ts:124-133 narrows claimed abilities with `scopeTokenAbilities`. DatabaseTokenGuard
  (guard.ts:121-131) returns the resolver's abilities unchanged, and the generated resolver copies the token row's
  `abilities` JSON with an unchecked cast (renderAuth.ts:48-56). The two guards honour different contracts for the
  same `AuthUser.abilities`.
- Proof: `bun abilityNarrowing.ts`
  ```
  JWT    user abilities: [] -> webhooks:write allowed? false
  Opaque user abilities: [ "webhooks:write", "audit:export" ] -> webhooks:write allowed? true
  ```
- Impact: a user demoted from admin keeps admin abilities on every opaque token issued before the demotion, until
  the token expires.
- Simplest fix: apply `scopeTokenAbilities(token.abilities, roleAbilities(user.role))` in DatabaseTokenGuard (or in
  AuthManager for every bearer principal), so every guard has one rule.
- Effort: S

### SEC-12 One secret feeds many HMAC purposes without key separation; no key ids for rotation
- Severity: medium   Category: security / SOLID
- Evidence: SESSION_SECRET (or its fallbacks) is used raw as the HMAC key for the session cookie
  (sessionCookie.ts:100-109), flash (flashSession.ts:23, 39-41), CSRF (csrfToken.ts:22), password confirmation
  (runtimeConfig.ts:128-134), pending MFA (renderAuth.ts pendingMfa uses sessionSecret), OAuth state and the PKCE
  seal (oauthState.ts:26-37, 172), signed URLs (runtimeConfig.ts:103-111, application.ts:383) and JWT
  (application.ts:382). Only password-confirm and pending-MFA add a purpose prefix
  (passwordConfirmCookie.ts:74, pendingMfaCookie.ts:20). No format carries a key id: JWT, session, CSRF, flash,
  the pepper (tokenHash.ts:5) and the queue handoff (queueHandoff.ts:119) each accept exactly one key.
- Proof: by reading (paths above). I checked the obvious cross-format substitutions (JWT and flash, session and
  flash, OAuth state and session) and none forge today, but only because of incidental format differences
  (a digit-only issuedAt, base64url JSON), not by design.
- Impact: a leak of one purpose key compromises all of them. Rotation is all-or-nothing: rotating SESSION_SECRET
  logs everyone out and invalidates JWTs, reset links and CSRF tokens at once. Rotating the pepper silently
  invalidates every API token and recovery code. Rotating the handoff key strands every queued job. A future format
  tweak can make two purposes collide.
- Simplest fix: derive purpose keys with HKDF(master, "strata:<purpose>:v1") in one `KeyRing` service, and accept
  `kid`-tagged values from a list of retained keys for verification. Breaking for stored cookies and tokens, which
  can be handled through a verify-old/sign-new window.
- Effort: M

### SEC-13 JWT validation ignores aud, iss, typ, nbf and future iat; no kid; numeric subjects only
- Severity: medium   Category: security / DX
- Evidence: jwt.ts:135-173 checks only the HMAC, `alg === 'HS256'` and `exp`. jwtGuard.ts:88-90 requires only a
  finite `iat`. jwtGuard.ts:37-49 accepts only positive-integer subjects. signJwt (jwt.ts:115-133) emits no
  `iss`, `aud` or `typ`.
- Proof: `bun jwtClaims.ts`
  ```
  foreign aud/iss, nbf and iat +1 day, unknown kid -> verifyJwt: ACCEPTED
  JwtGuard on that token: authenticated
  JwtGuard, UUID subject: invalid
  ```
- Impact: any token signed with the same key (another service sharing the secret, or a token minted for a
  different audience) is accepted. Without `kid`, keys cannot be rotated with overlap. Apps with UUID user keys
  cannot use JwtGuard.
- Simplest fix: emit and require `iss`, `aud` and `typ: "at+jwt"`. Reject `nbf` or `iat` beyond a small skew.
  Select keys by `kid` from a keyring. Make the subject parser part of the directory contract.
- Effort: S

### SEC-14 OIDC: issuers with a trailing slash never verify, and at_hash is always required
- Severity: medium   Category: bug / DX
- Evidence: oidcIdToken.ts:70-72 and 264 strip the configured issuer's trailing slash but compare `iss` verbatim.
  oidcIdToken.ts:290-299 demands `at_hash` whenever an access token is passed, and oidcProvider.ts:156-170 always
  passes one. OIDC Core 3.1.3.6 makes `at_hash` OPTIONAL in the code flow, and AUTH.md:161 says it "is verified when
  present". The discovery `issuer` is stored but never compared (oidcIdToken.ts:152-173). There is no clock-skew
  allowance on exp or nbf (309-319).
- Proof: `bun oidcClaims.ts` (local RS256 IdP on 127.0.0.1)
  ```
  issuer without slash, iss without slash    -> accepted
  issuer "https://t.auth0.com/" (as published) -> OIDC ID token issuer mismatch.
  valid code-flow token without at_hash       -> OIDC ID token access token hash mismatch.
  ```
- Impact: login is impossible with IdPs whose issuer ends in "/" (Auth0 publishes it that way) and with IdPs that
  omit `at_hash` in the code flow.
- Simplest fix: compare `iss` to the configured issuer exactly as configured. Verify `at_hash` only when present.
  Check that the discovery `issuer` equals the configured issuer. Allow a small skew.
- Effort: S

### SEC-15 Generated bearer and JWT principals carry no abilities, so every wrapAbility route rejects them
- Severity: medium   Category: DX
- Evidence: generated opaque login stores `abilities: JSON.stringify([])` (renderApiRoutes.ts:78), and generated JWT
  mint sets `abilities: []` (renderApiRoutes.ts:183-189). JwtGuard narrows `[]` to `[]` (jwtGuard.ts:129-132).
  `make:module` protects its API routes with `kernel.wrapAbility` (packages/strata-cli/src/scaffold/renderRlsModule.ts:178-196).
  No generated endpoint mints a scoped token. AUTH.md:20 advises "rank 2 with a tight ability list".
- Proof: `bun bearerNoAbilities.ts`
  ```
  admin via JWT     abilities [] | webhooks:read -> false
  admin via session abilities 8 grants | webhooks:read -> true
  ```
- Impact: an SPA or mobile client built on the documented token path cannot call any ability-guarded endpoint,
  even as admin, while the same user with a cookie can. Developers will reach for `["*"]` tokens or bypass
  `wrapAbility`.
- Simplest fix: login tokens default to the role's grants (or `abilities` undefined, meaning "role grants", narrowed
  at request time), plus a token-mint endpoint that accepts a subset.
- Effort: S

### SEC-16 Guard dispatch uses magic names and instanceof; the auth surface is sprawling
- Severity: medium   Category: SOLID / simplicity
- Evidence: guard.ts:158-162 (Bearer tries only `api|access_token|token|jwt`, Basic only `basic`, cookies only
  `web|session|default`) and 289-292, 331-337 (default guard consulted only if `instanceof` one of three built-in
  classes or BasicAuthGuard). There are 9 guard classes (Guest, ApiToken, DatabaseToken, Composite, Jwt, Basic,
  Session, CookieSession, plus the CookieSessionAuthManager subclass), two manager construction paths
  (providers/auth.ts:42-173, web/session.ts:418-497) and 25 `wrap*` methods on HttpKernel with Web/API twins
  (httpKernel.ts:220-653). Routes are public unless wrapped.
- Proof: `bun guardDispatch.ts`
  ```
  registered as "pat":     invalid | guard called 0 times
  as the default guard:    invalid | guard called 0 times
  registered as "token":   authenticated | guard called 1 times
  ```
- Impact: adding a guard (PAT, OAuth introspection, mTLS) means knowing undocumented magic names or editing core.
  Authorization intent is spread across many wrapper combinations, which makes missing checks easy and reviews hard.
- Simplest fix: each guard declares the schemes it handles (`schemes: ['bearer']`), and the manager iterates
  guards by scheme in registration order. Collapse the wrappers into one declarative route option
  (`{ auth: 'required', ability, policy, verified, confirm }`) with a deny-by-default flag for API routes.
- Effort: M

### SEC-17 Forgot-password is unthrottled on HTML, and outstanding reset tokens survive a reset
- Severity: medium   Category: security (abuse)
- Evidence: HTML `POST /forgot-password` is `kernel.wrapWeb(...)` (renderBrowserRoutes.ts:225), and the `web` group
  is flash plus CSRF only (httpKernel.ts:301-304). The JSON variant has only the general API throttle
  (renderApiRoutes.ts:240-255). Every request inserts a new 1-hour token (accountWorkflows.ts:156-185).
  `revokeUserSessions` deletes sessions and API tokens but not `auth_one_time_tokens` (oneTimeToken.ts:89-113),
  and consuming one token leaves the user's others valid.
- Proof: by reading (paths above).
- Impact: an attacker can mail-bomb any address with reset mail (hurting mail reputation and cost) and grow
  `auth_one_time_tokens` without bound. A reset link leaked earlier stays usable for up to an hour after the user
  resets.
- Simplest fix: put forgot-password and verification resend behind a per-email and per-IP throttle (as with the
  register throttle). Delete the user's unconsumed tokens of the same purpose on issue and on successful reset.
- Effort: S

### SEC-18 SCIM tenant tokens: lossy parsing, a forced global token and no path to scale
- Severity: medium   Category: security / DX / performance
- Evidence: scimTenantTokens.ts:10-24 (`entry.split(':')` truncates tokens at the second colon; malformed entries
  are dropped silently; duplicate tokens are accepted); 41-45 (first match wins); 47-55 (global token always maps
  to tenant 1). secretsGuard.ts:148-156 requires SCIM_BEARER_TOKEN when FEATURE_SCIM is on, even for per-tenant
  setups. All tokens live in plaintext in one env var and are parsed and scanned linearly on every request.
- Proof: `bun scimTokens.ts`
  ```
  parsed map: Map(4) { 5: "k9", 6: "short-tok", 7: "short-tok", 8: "typo-but-skipped?" }
  presenting only "k9" resolves tenant 5
  tenant 7 token resolves tenant 6 (duplicate token, first entry wins)
  prod per-tenant SCIM only -> Production startup blocked: rotate SCIM_BEARER_TOKEN away from published test defaults.
  global SCIM_BEARER_TOKEN always maps to tenant 1
  ```
- Impact: weakened tokens, cross-tenant provisioning when an operator reuses a token, and a mandatory extra
  credential for tenant 1. A redeploy is needed per tenant, which does not work for thousands of tenants.
- Simplest fix: store hashed per-tenant SCIM tokens in a table (lookup by HMAC). Reject malformed or duplicate
  config at boot. Make the global token optional.
- Effort: M

### SEC-19 Field-encryption key rotation requires full write downtime; legacy v1 reuses the AES key for HMAC (design gap)
- Severity: medium   Category: security / ops (design gap)
- Evidence: ENCRYPTION-ROTATION.md ("Stop admission and drain every HTTP process, worker, scheduler ...", "This
  release supports maintenance-mode rotation"; integer primary keys only). fieldEncryption.ts:64-73 and 138: the
  v1 key encrypts (AES-GCM) and also keys the email lookup HMAC. v1 ciphertext has no AAD (105-117), so an email
  ciphertext is a valid MFA ciphertext.
- Proof: by reading (paths above).
- Impact: a large app cannot rotate a compromised key without an outage. Retiring the v1 key is entangled with
  the lookup index.
- Simplest fix: support online ciphertext rotation (readers already accept retained keys; re-encrypt in batches
  with compare-and-set, with no writer stop) and keep lookup-key migration as the only maintenance-mode step. For
  new installs, derive separate encryption and lookup subkeys with HKDF.
- Effort: L

### SEC-20 TOTP codes can be replayed within the verification window
- Severity: low   Category: security
- Evidence: totp.ts:101-129 accepts any code from steps t-1..t+1 and keeps no last-used step. AUTH.md:110 says
  replay prevention is not provided. RFC 6238 §5.2 says the verifier MUST NOT accept a second use.
- Proof: by reading.
- Impact: a shoulder-surfed or proxied code works again for up to about 90 s, and Basic+MFA re-sends the same code
  on every request.
- Simplest fix: store `mfa_last_step` and require a strictly greater step on each success (Basic would need a
  session, or no MFA over Basic).
- Effort: S

### SEC-21 SAML replay retention is a fixed 1 h; only one app-wide IdP
- Severity: low   Category: security (design gap)
- Evidence: samlAssertionReplay.ts:16 and 54-73 drop IDs after 1 h regardless of the assertion's lifetime.
  samlServiceProvider.ts:97-103 puts no upper bound on SubjectConfirmationData NotOnOrAfter. readSamlEnvOptions
  (samlServiceProvider.ts:189-209) supports one IdP per application.
- Proof: by reading.
- Impact: an IdP that issues assertions valid for over 1 h allows replay once the ID is purged. B2B multi-tenant
  apps cannot give each tenant its own IdP.
- Simplest fix: store `expires_at = NotOnOrAfter + skew` per ID and reject assertions that outlive the retention.
  Make the SAML config per tenant (looked up by tenant).
- Effort: S (replay) / M (per-tenant)

### SEC-22 No authentication audit trail; logSecurityEvent bypasses the logger
- Severity: low   Category: security / ops
- Evidence: securityEvents.ts:8-24 writes with `console.log`, and `...details` overrides `user_id`, `ip_address` and
  `level`. Its only call site is requireGlobalAdminMiddleware.ts:14. The generated auth flows log no failed logins,
  MFA failures, resets, token mints, SCIM suspensions or lockouts (`grep audit packages/strata-starter/src/auth`
  finds nothing).
- Proof: by reading.
- Impact: brute force, account takeover or SCIM deprovisioning cannot be detected or investigated.
- Simplest fix: add an `AuthEvents` port (login_failed, mfa_failed, password_reset, token_issued/revoked,
  account_suspended) routed through the structured logger and audit log, with fixed fields that callers cannot
  override.
- Effort: M

### SEC-23 Cookie hardening: no __Host- prefix, fixed un-prefixed names, PKCE verifier only signed
- Severity: low   Category: security
- Evidence: session cookies (sessionCookie.ts:286, bootstrap/web/session.ts cookieHeader) use plain names.
  `strata_mfa_pending` (pendingMfaCookie.ts:6), `oauth_state`, `saml_state` and `oidc_pkce` (oauthState.ts:7-11)
  ignore APP_KEY_PREFIX. The PKCE seal is base64 JSON plus an HMAC, so the code verifier is readable
  (oauthState.ts:162-178).
- Proof: by reading.
- Impact: in subdomain-per-tenant deployments, a sibling subdomain can toss cookies onto the parent domain
  (session swap, login CSRF). Two apps on one host collide on the fixed names.
- Simplest fix: use `__Host-` names in production (Secure, Path=/, no Domain), derive every name from one cookie
  namer, and encrypt the PKCE seal (or keep the verifier server-side).
- Effort: S

### SEC-24 `signedUrl()` (no expiry) produces URLs that never validate
- Severity: low   Category: bug
- Evidence: signedUrl.ts:70-80 signs without `expires`; hasValidSignature returns false when `expires` is missing
  (signedUrl.ts:132-136). `signedUrl` is a root export (public-api.ts:591).
- Proof: `bun signedUrlNoExpiry.ts`
  ```
  signedUrl()           /invites/accept?invite=42&signature=549a... -> valid? false
  temporarySignedUrl()  /invites/accept?invite=42&expires=1797... -> valid? true
  ```
- Impact: a public API that cannot work, with no error to tell the developer why.
- Simplest fix: remove `signedUrl` (permanent signed links are poor practice anyway) or require an expiry. Breaking.
- Effort: S

### SEC-25 Duplicated authorization helpers and one-line shims
- Severity: low   Category: simplicity / SOLID
- Evidence: `hasMinimumOrgRole` exists twice with different signatures (accessControl.ts:111-120 and
  membershipContext.ts:66-76), and the role rank table is duplicated. Four re-export shim files exist
  (auth/membershipService.ts, membershipMiddleware.ts, resolveMembershipService.ts, bootstrap/membershipService.ts).
  `revokeUserSessions` lives in oneTimeToken.ts:89. "admin" has two definitions: `['*']` in abilityCatalog.ts:186-194
  and ADMIN_ABILITIES in application.ts:387. Global admin is the magic string `role === 'admin'`
  (accessControl.ts:107-109), the same word as the org role "admin".
- Proof: by reading.
- Impact: callers can pick the wrong helper. Mapping an org role into `AuthUser.role` silently creates a platform
  admin, who can switch tenants with `x-tenant-id` (tenantMiddleware.ts:71-79).
- Simplest fix: keep one rank table and one helper, delete the shims, move session revocation to a credentials
  module, and represent platform admin with a dedicated boolean claim rather than a role string.
- Effort: S

---

## Checked and sound
- JWT core: HS256 only, `alg` checked after a timing-safe MAC compare, `none` and empty signatures rejected, `exp`
  required. The account record is authoritative for role and verification. `auth_version` epochs and the
  `session_valid_after` watermark revoke on password reset, MFA change and SCIM transitions.
- Passwords: bcrypt cost 12 through Bun. Inputs over 72 bytes are pre-hashed (verified by `bcrypt72.ts`: a
  password differing after byte 72 is rejected). Missing accounts spend an equal-cost dummy verify (password.ts,
  BasicAuthGuard.rejectWithUniformCost). Login and registration responses are neutral.
- Timing-safe comparison is used for every MAC and secret compare reviewed: session, flash, CSRF, OAuth state,
  PKCE seal, pending MFA, password confirm, signed URLs, Stripe, queue handoff, SCIM, static API tokens, recovery
  codes and TOTP.
- Credential storage: API tokens, one-time tokens and recovery codes are HMAC-SHA256 with a pepper (256-bit or
  128-bit random values). DB sessions use 256-bit random ids and HMAC-signed cookies, get a new id on every login,
  and logout deletes the row. HttpOnly, SameSite=Lax and Secure in production.
- Authorization defaults: PolicyGate grants only on an exact `true`, blocks prototype action names, and missing
  policies deny. requireAbility and requireGlobalAdmin deny by default. MembershipService denies anonymous callers.
- Tenancy: a non-admin `x-tenant-id` mismatch is rejected. Guest and tenant dev headers are off in production and
  blocked at boot. The RLS role check covers both the URL denylist and live `pg_roles`. The tenant context is a
  frozen, detached snapshot. Tenant resolver identity is verified.
- OIDC: RS256 only, JWKS refresh on unknown kid, aud/azp/nonce/exp/nbf checked, PKCE S256, `email_verified`
  required, SSRF-safe fetch with address pinning and no redirects. GitHub requires a verified email.
- SAML: signed responses required in production, issuer, Recipient and Destination checks, a SQL replay store, and
  RelayState bound to the browser.
- Field encryption v2: AES-256-GCM, random 96-bit IV, AAD binding key id and purpose, canonical payload checks, and
  errors that reveal no secrets. Keyring configuration is validated at boot.
- Queue handoff (as a primitive): HMAC-SHA256, timing-safe, binds audience, job name and canonical payload hash,
  size-bounded, at least 32-byte key. Replayable by design and documented as such; no expiry or kid (folded into
  SEC-12).
- Stripe webhook: tolerance window, multiple v1 signatures, timing-safe compare. Intended-URL and redirect
  sanitising reject protocol-relative, backslash and encoded external targets.

## Not checked
- An end-to-end generated app (no worktree build). Generated behaviour was traced from the starter templates.
- MySQL-specific RLS and lock paths, live IdPs, the CSRF middleware's Origin enforcement (http scope), and outgoing
  webhook signing (no timestamp; outside this scope).
