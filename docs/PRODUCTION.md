# Production deployment

Use Bun >=1.5.0 for generated apps. They pin the tested Bun 1.5.0 runtime. Qualify the actual Linux image, database service, Redis, mail provider, and ingress used by your deployment. Package checks do not certify a hosting provider or application configuration.

## Build and release

1. Commit application source and root/frontend lockfiles. Install from the lockfile and run application checks.
2. Back up data and confirm the release's schema changes are compatible with running HTTP processes and workers.
3. Run `bun run db:migrate` once as an explicit deployment step with migration credentials.
4. Start HTTP and required workers with runtime credentials; admit traffic after `/health` succeeds.

Generated React applications render their pages on the server, so there is no separate frontend build step. The generated Dockerfile builds the whole application.

When changing the PostgreSQL major version, use a supported data migration
procedure such as backup and restore, and verify the new instance before
redirecting production traffic. Apply application schema migrations separately
from the PostgreSQL server update.

`strata start` does not migrate in production. Do not run fresh/reset commands or demo seeding against production. Provision the first administrator with the [initial-admin command](INITIAL-ADMIN.md).

The generated Dockerfile uses a non-root user and starts the local CLI directly. Build it from the generated app directory:

```bash
docker build -t my-app .
docker run --rm --stop-timeout 35 -p 3000:3000 --env-file .env.production my-app
```

Mount persistent storage at the configured path for local uploads, or use a shared S3 bucket. See [storage configuration](STORAGE.md). Generated Compose files and `.env.example` are development starting points; replace credentials and review network exposure before deployment. Keep databases, Redis, and administrative tools off public ingress.

## Environment and secrets

Set explicit deployment values; do not copy development secrets into production:

```dotenv
APP_ENV=production
APP_DEBUG=false
APP_URL=https://app.example.com
AUTH_DEV_HEADERS=false
TENANT_DEV_HEADERS=false
FEATURE_PUBLIC_READS=false
```

Every boot first checks the typed variables the framework reads (drivers, modes, integers and
`true`/`false` flags) against `frameworkEnvSchema` from `@getstrata/bootstrap`, before the
secrets checks, provisioning, migrations or any connection. One `EnvValidationError` lists every
invalid value, for example:

```text
Invalid environment:
  QUEUE_DRIVER="Redis": expected one of sync, redis
  AUTH_DEV_HEADERS="1": expected true or false
```

Flags accept exactly `true` or `false`. Integer settings accept whole decimal
numbers. A blank value counts as unset and falls back to the application
default, then the framework default. Explicit settings for disabled features
also undergo validation. Supply a complete `postgres://` or `postgresql://` URL
for the database. Validation reports its variable name and keeps credentials private.

Declare custom credentials in `environmentSchema: { PAYMENTS: { required: true, secret: true } }` in `defineApplication`.
Boot and `secrets:check` reject the reserved `change-me` marker in those fields
in production, including schema defaults and URL-encoded credentials in a connection
string. Diagnostics name the field and omit its value. Use `required` for credentials
that must be present. The framework cannot infer every application's secret names.

Production checks also apply to staging, `NODE_ENV=production`, unrecognized `APP_ENV` values, and an unset `APP_ENV` unless `NODE_ENV` is `development` or `test`. Generated application startup runs `assertProductionSecrets()`. Check configuration before promotion from inside the app, with the environment the deployment uses:

```bash
APP_ENV=production bun strata secrets:check
```

`secrets:check` validates the framework settings and applies the production secret rules to the environment it runs with (Bun also loads `.env` from the current directory). It does not boot the application, open connections or print values, and it refuses to run unless that environment counts as production. With `src/app.ts`, the check resolves the environment through the application's definition, exactly as at boot, and the boot's production warnings print. Without that file it checks the environment alone and says so. For a production app with tenancy and no `tenants.publicHost`, boot and the check warn that guests are served only on the `APP_URL` host.

The checks reject generated `change-me` placeholders, the example encryption key, HMAC keys shorter than 32 characters, a missing runtime database URL, an unset `QUEUE_DRIVER`, `CACHE_DRIVER`, `MAIL_DRIVER` or `STORAGE_DRIVER`, `TOKEN_HASH_PEPPER` or a required signing key, `AUTH_DEV_HEADERS=true`, published test tokens, and unsafe enabled-feature settings. They run before any other production setting is read, and one error lists every problem they find, for example:

```text
Production startup blocked by 2 problems; fix them all before restarting:
  - Missing required settings: DATABASE_URL, SESSION_SECRET, MAIL_DRIVER. Set them in .env (see .env.example) or the environment.
  - replace the generated placeholder values for TOKEN_HASH_PEPPER.
```

Every absent setting is named in the one `Missing required settings` message, and a single problem is reported on its own. A `mail` or `storage` factory in `defineApplication` replaces its driver setting. Choose each driver even where the value is the local default (`CACHE_DRIVER=array`, `QUEUE_DRIVER=sync`, `STORAGE_DRIVER=local`). `bun strata migrate` needs the database URLs only.

An application without `auth` asks for no `TOKEN_HASH_PEPPER`, and an API without `auth` for no `CSRF_SECRET` either: it reads no cookie that signs anyone in. Use `MAIL_DRIVER=smtp` with authenticated TLS. The explicit `MAIL_DRIVER=log`, `MAIL_ALLOW_LOG_IN_PRODUCTION=true` exception is only for applications that send no mail or use an injected Mailer. They warn about the `array` cache and `sync` queue drivers, which do not share state between replicas, about `local` storage and about a `log` mail driver. They are configuration checks, not a substitute for testing the deployed service.

| Configuration                   | Required use                                                                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                  | Runtime database; `APP_DATABASE_URL`, when set, overrides it for application execution.                                                            |
| `SESSION_SECRET`                | Cookie authentication and React browser views; use at least 32 characters. API-only token apps do not require it.                                  |
| `CSRF_SECRET`                   | For custom CSRF-enabled APIs. Browser apps can use `SESSION_SECRET`. Generated bearer-only APIs need neither key.                                  |
| `SIGNED_URL_SECRET`             | Dedicated signing secret for generated account flows without cookie authentication. Follow the selected app's `.env.example`.                      |
| `TOKEN_HASH_PEPPER`             | Applications with `auth`; use a private key of at least 32 characters for API tokens, account tokens and recovery hashes.                          |
| `API_TOKEN_DEFAULT_EXPIRY_DAYS` | Positive expiry when opaque API tokens are enabled.                                                                                                |
| `JWT_SECRET`                    | Only for a JWT guard the application registers itself; starters do not generate JWT authentication.                                                |
| `OAUTH_STATE_SECRET`            | OAuth, OIDC, or SAML; configure provider credentials and callback URLs too.                                                                        |
| `KMS_ENCRYPTION_KEYRING`        | MFA or field encryption; preserve keys needed to read existing data. MFA is on unless `config/auth.ts` sets `mfa: false`, so the boot requires it. |
| `SCIM_BEARER_TOKEN`             | SCIM; configure per-tenant mappings with `SCIM_TENANT_TOKENS` when needed.                                                                         |
| `STRIPE_WEBHOOK_SECRET`         | Enabled billing webhooks.                                                                                                                          |
| `METRICS_TOKEN`                 | Bearer token for `/metrics`. Required in production; once set, every environment requires it.                                                      |
| `OPERATIONS_DATABASE_URL`       | RLS only: a separate operations login targeting the selected runtime database; required for HTTP, worker and command boots.                        |
| `REDIS_URL`                     | Selected Redis cache, queue, or shared throttles. Redis 8.12 or newer; boot refuses an older server.                                               |

Account capabilities are selected in `src/config/auth.ts`, not by environment variables. Email verification and MFA are on unless it says `emailVerification: false` or `mfa: false`. See [authentication](AUTH.md#named-guards).

Explicit encryption keyrings are validated even when encryption features are disabled. Plan reader compatibility before rotating keys, retain required old keys, and test restoration with the retained key material. SAML production responses must be signed. Unknown upload MIME types are rejected in production; retain the allowlist and inspect accepted content as needed. See [authentication](AUTH.md) and [integrations](INTEGRATIONS.md) for feature-specific configuration.

## Database identities

HTTP and workers should use a restricted runtime identity. Keep `MIGRATION_DATABASE_URL` and provisioning credentials in the administrative deployment process, targeting the same application database.

For PostgreSQL RLS, the runtime role must be non-owning, `NOSUPERUSER`, and `NOBYPASSRLS`. Runtime startup rejects `postgres`/`root` usernames and checks live role privileges, including outside production. Preserve `FORCE ROW LEVEL SECURITY`, generated policies, and transaction-local tenant context. Generated PostgreSQL runtime URLs use `strata_app`; replace its development password.

RLS boots also require `OPERATIONS_DATABASE_URL` for a different, non-superuser `BYPASSRLS` login. Its host, port and database must match the selected runtime URL (`APP_DATABASE_URL` when supplied, otherwise `DATABASE_URL`). The restricted runtime role must not be able to assume that operations role. Provision both roles and their table/sequence grants before deployment; see [PostgreSQL provisioning](POSTGRES-PROVISIONING.md). The application owns the separate operations pool for system work; ordinary requests retain the restricted runtime identity. Keep both credentials private, and keep migration/provisioning administrator credentials out of HTTP and worker environments. Omit `OPERATIONS_DATABASE_URL` when tenancy is `none`; that combination is rejected.

Generated bearer-only projects do not use cookie CSRF. Set `SIGNED_URL_SECRET` for account links, and a positive `API_TOKEN_DEFAULT_EXPIRY_DAYS`. React requires `SESSION_SECRET`. Set a separate `JWT_SECRET` if you explicitly register JWT. Configure working mail delivery and protect the MFA encryption keys and recovery codes. Verify the initial administrator's email and enroll MFA before relying on privileged access. Keep public signup disabled unless the application needs it.

Managed PostgreSQL services may allow schema migrations while restricting cluster-wide role provisioning. Qualify those operations separately; `CREATEROLE` alone does not authorize every provisioning operation. See [PostgreSQL provisioning](POSTGRES-PROVISIONING.md) and [tenancy](TENANCY.md).

## HTTPS, proxy trust, and CSRF

`APP_URL` selects public links and redirects; it does not change the request URL or establish proxy trust. Serve cookie authentication over HTTPS. Without an explicit CSRF target, cookie-form origin checks accept the browser's `Origin` when it equals the request URL's origin or, in production, the origin of `APP_URL`. HTTPS termination with an HTTP upstream therefore works without further settings. Production boot fails when `APP_URL` is not an HTTP(S) URL. This default adds no host check: other hostnames keep their own same-origin forms.

To also refuse every request whose `Host` is not the one public origin preserved by ingress, explicitly configure:

```dotenv
APP_URL=https://app.example.com
CSRF_TARGET_ORIGIN=https://app.example.com
HOST=0.0.0.0
```

`CSRF_TARGET_ORIGIN` must be one HTTP(S) origin without credentials, a non-root path, query, fragment, or wildcard. Empty or invalid explicit values refuse kernel construction. The boot reads it from its environment before routes are assembled.

With this policy, both request URL authority and the actual `Host` header must match the configured authority, including its port. Backend HTTP or HTTPS is allowed. Host admission runs on safe methods too, before token issuance and existing CSRF exemptions. It applies where that middleware runs; it is not a server-wide virtual-host firewall for health probes, static assets, or preflights.

On cookie-enabled apps, mutating cookie/anonymous requests still require a matching signed CSRF cookie/token and a valid browser `Origin` equal to the target. Missing/null/hostile origins and conflicting/missing hosts fail closed. Preserve the public authority at the proxy; forwarding headers cannot approve another origin. Multi-origin or host-rewriting deployments need an explicit application policy.

Keep backend access restricted and approve ingress hosts. A direct client with the approved Host/Origin and valid cookie/token can satisfy CSRF; this setting does not authenticate the proxy. Test form GET, cookie/token exchange, and POST through every ingress path, plus invalid tokens, hostile origins, unknown hosts, and direct-backend traffic.

Configure each trust mechanism separately:

- `CORS_ALLOWED_ORIGINS`: explicit browser origins; production rejects `*`. `CORS_ADDITIONAL_ALLOWED_HEADERS` extends allowed request-header names and does not grant CSRF exemptions.
- `TRUSTED_PROXIES` (addresses or CIDR ranges) or `TRUSTED_PROXY_HOPS` (a count): which proxies' `X-Forwarded-For` names the client for throttles, logs, sessions and security events. `X-Forwarded-For` is read from the right and stops at the first address that is not a trusted proxy. Use hop mode only when the app is reachable through those proxies alone. Neither setting authorizes origins.
- `TRUST_FORWARDED_HOST=true`: lets a proxy listed in `TRUSTED_PROXIES` supply `X-Forwarded-Host` for tenant selection. Enable it only when that proxy overwrites or strips the header; see [tenancy](TENANCY.md).
- `HOST`: TCP listen address only.

Public reads require deliberate admission. Generated apps default to authenticated reads; tenant-enabled public routes need trusted tenant resolution. The generated production mapping recognizes the configured `APP_URL` hostname as starter tenant 1; replace that mapping for the application's actual public tenants. See [native HTTP](NATIVE-HTTP.md) for request and response contracts.

## Readiness, workers, and shutdown

Generated `/health` returns plain `ok` (200) or `degraded` (503). It checks the database, configured Redis, and schema readability using the runtime identity, without authentication, tenant selection, RLS bypass, or application rows in the response. Zero visible rows is healthy.

Use `/health` or the JSON `/ready` endpoint to gate traffic. Both check
dependencies and the migration inventory captured at HTTP boot. Pending files
or a changed checksum keep an instance out of rotation. Deploy the migrations
with the application and restart the HTTP processes after changing the file
inventory. Use `/live` for liveness so a dependency outage does not cause a
restart loop. Set `APP_DEBUG=false` to keep diagnostic details private and
restrict access to infrastructure probes.

HTTP, Redis queue workers, and durable outbox workers are separate processes:

```bash
bun run start
bun run queue:work
bun run outbox:work
```

Run only workers the app needs. Outbox delivery requires migrations and registered listeners; Redis queue workers require `QUEUE_DRIVER=redis` and `REDIS_URL`. Share application configuration, database, Redis namespace, and `APP_KEY_PREFIX` across the relevant processes. Idle polling is normal and is not evidence of dependency health.

Keep termination grace longer than `SHUTDOWN_TIMEOUT_MS` (default 30 seconds). The acceptance Compose stack sets `STOP_GRACE_PERIOD` to 35 seconds by default for its HTTP and worker services. Increase the grace period when you raise the application budget. The CLI forwards SIGINT/SIGTERM. A signal sent to the whole process group (Ctrl-C, systemd's default `KillMode=control-group`, GNU `timeout`) reaches each process more than once within milliseconds; every delivery within one second of the first counts as one request and drains. A second signal a second or more later forces exit code 1. If the `strata start` or `strata dev` wrapper is killed outright (SIGKILL), its server notices within 250 ms that its parent is gone and shuts down as on SIGTERM, within `SHUTDOWN_TIMEOUT_MS`. The same holds one level up: when the `bun run` or `bun strata` runner that started `strata start`, `queue:work`, `outbox:work` or `schedule:run` is killed outright, the command shuts down gracefully (see [lifecycle](LIFECYCLE.md)). A wrapper started under a Bun `--no-orphans` ancestor inherits that mode (`BUN_FEATURE_FLAG_NO_ORPHANS`), and Bun then kills the server outright when the wrapper dies, without this graceful stop. Application lifecycle ownership stops admission, drains active work, flushes telemetry, and closes owned resources. Test SIGTERM with active requests and jobs on the deployed image. Coordinate code and schema rollback; restoring an older lockfile does not reverse database changes. `bun strata migrate:rollback` runs outside `local`, `development` and `test` (including staging and any unrecognised `APP_ENV`) only with `--force`. The application's `migrations.rollback(environment, { force: true })`, which `buildApplication` returns and the command calls, applies the same rule to the environment it is given.

See [lifecycle](LIFECYCLE.md), [queues](QUEUES.md), and [scheduler ownership](SCHEDULER.md). Production scheduling uses Redis coordination by default; effects still require application idempotency, and leases do not supply database fencing or automatic catch-up.

## Operations and recovery

Use Redis for shared throttling across replicas. Memory limits are process-local. A configured Redis throttle fails closed with controlled 503 responses when its store is unavailable; it does not fall back to memory. Alert on sustained admission failures and dependency outages.

Monitor HTTP errors, latency, worker backlog/failures, and resource limits. Keep registered route templates in metrics and traces rather than raw paths or tenant identifiers; retain bounded telemetry and trusted collector configuration. See [runtime metrics](RUNTIME-METRICS.md) and [tracing](TRACING.md).

Back up the database, uploaded objects, encryption key material, and deployment configuration according to recovery objectives. Test restoration into an isolated environment, including encrypted data, tenant isolation, and pending job/outbox behavior. Reconcile external side effects before replaying work. A successful migration or backup command alone does not qualify restore, failover, provider permissions, or disaster recovery.

## Maintenance mode

Run `bun strata down --retry=60` in the application directory. On each host
the running application server reads `.strata/maintenance.json` at boot and
once per second. New requests reaching the transport receive HTTP 503 with
`Retry-After` and `Cache-Control: no-store`. The `/live` probe remains available.
A malformed marker requests a 60-second retry. Run `bun strata up` to remove it.
Static files served directly by Bun or an ingress, work already in progress,
workers and scheduled tasks are outside this gate. Coordinate replicas at the
ingress if local filesystems are independent or read-only.
