# Deployment

A generated app comes with a `Dockerfile`. You need PostgreSQL 19 or newer, Redis 8.12 or newer if you use it, and an SMTP server.

```sh
docker build -t shop .
docker run --rm --env-file .env.production shop bun strata secrets:check
docker run --rm --env-file .env.migrate shop bun strata migrate
docker run -p 3000:3000 --stop-timeout 35 --env-file .env.production shop
```

Run `migrate` once per release, before you start the new version. `strata start` does not migrate in production. `migrate` needs `MIGRATION_DATABASE_URL`: `.env.migrate` is `.env.production` plus that line. Keep it out of the running containers' environment. In a `--env-file` file, write values without quotes, `KMS_ENCRYPTION_KEYRING` too. Without Docker, install with the lockfile and run `bun strata build`, then `bun strata start`. Note that `strata start` reads a `.env` file in the app directory, so keep your development file off the server.

## Environment

```sh
APP_ENV=production
APP_URL=https://shop.example.com
DATABASE_URL=postgres://shop_runtime:PASSWORD@db:5432/shop
REDIS_URL=redis://:PASSWORD@redis:6379
QUEUE_DRIVER=redis
CACHE_DRIVER=redis
STORAGE_DRIVER=local
MAIL_DRIVER=smtp
MAIL_HOST=smtp.example.com
MAIL_PORT=587
MAIL_FROM=no-reply@example.com
MAIL_USERNAME=shop
MAIL_PASSWORD=PASSWORD
SESSION_SECRET=...
SIGNED_URL_SECRET=...
TOKEN_HASH_PEPPER=...
KMS_ENCRYPTION_KEYRING=...
METRICS_TOKEN=...
```

Secrets are private random values of at least 32 characters; `openssl rand -hex 32` makes one. Never copy development values. [Workspaces](workspaces.md) also need `OPERATIONS_DATABASE_URL`, see [database roles](database-roles.md). The keyring is described in [encryption](encryption.md).

| Setting                                                         | When                                                                                                               |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `SESSION_SECRET`                                                | Cookie sign-in and React pages.                                                                                    |
| `SIGNED_URL_SECRET`, `TOKEN_HASH_PEPPER`                        | Accounts.                                                                                                          |
| `KMS_ENCRYPTION_KEYRING`                                        | MFA (on unless `mfa: false`), encrypted columns, outbound webhooks.                                                |
| `API_TOKEN_DEFAULT_EXPIRY_DAYS`                                 | API tokens (the `api` guard).                                                                                      |
| `METRICS_TOKEN`                                                 | Required to read `/metrics`, see [observability](observability.md).                                                |
| `QUEUE_DRIVER`, `CACHE_DRIVER`, `MAIL_DRIVER`, `STORAGE_DRIVER` | Always choose them. `local` storage needs a persistent disk; `array` and `sync` do not share state between copies. |
| `APP_KEY_PREFIX`                                                | Same for all processes of one app, different between apps.                                                         |

Flags are `true` or `false`. Numbers are whole. A blank value counts as unset.

Production rules apply to `APP_ENV=production` and also to staging, any unknown `APP_ENV`, and `NODE_ENV=production`. Startup refuses placeholder values with `change-me`, short keys, `AUTH_DEV_HEADERS=true`, `TENANT_DEV_HEADERS=true`, a missing setting from the list, and `MAIL_DRIVER=log` (allowed only with `MAIL_ALLOW_LOG_IN_PRODUCTION=true`, for apps that send no mail). `secrets:check` runs the same checks without starting anything. To check secrets of your own, declare them in `environmentSchema` of `defineApplication`: `{ PAYMENTS_KEY: { required: true, secret: true } }`.

## Behind a proxy

Serve HTTPS. Set `APP_URL` to the public origin: form posts from it are accepted when TLS ends at the proxy. Keep the app reachable only through your proxy.

| Setting                                   | Use                                                                                                                  |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `HOST`, `PORT`                            | Listen address. Production listens on all interfaces, development on `127.0.0.1`.                                    |
| `TRUSTED_PROXIES` or `TRUSTED_PROXY_HOPS` | Which proxies may name the client's address.                                                                         |
| `TRUST_FORWARDED_HOST=true`               | A trusted proxy names the host, for workspaces.                                                                      |
| `CSRF_TARGET_ORIGIN`                      | One origin, such as `https://shop.example.com`: refuse requests for any other host.                                  |
| `CORS_ALLOWED_ORIGINS`                    | Browser origins of other sites. Production refuses `*`. `CORS_ADDITIONAL_ALLOWED_HEADERS` adds request header names. |

## Processes

Run the server, and only the workers you use: `queue:work` for [jobs](jobs.md) on Redis, `outbox:work` for [durable events](events.md), and `schedule:run` each minute for the [schedule](schedule.md). Give them the same database, Redis and `APP_KEY_PREFIX`.

On `SIGTERM` each stops taking work and finishes what it has, within `SHUTDOWN_TIMEOUT_MS` (30000). What is still running then is cut off: jobs and events are delivered again, a scheduled task runs again only with `catchUpMinutes`, and a request is not repeated. Give your platform a few seconds more. A second signal more than a second later stops it at once.

## First administrator

Stop the server and workers first.

```sh
bun strata workspace:create acme
bun strata auth:provision-admin --email ops@example.com --name "Ops" --tenant 1 --password-stdin < /run/secrets/admin_password
```

The first command is for workspaces only, on a new database: it prints the id to pass as `--tenant`. Without workspaces, omit `--tenant`. The password comes from standard input, 16 characters or more, at most 256 bytes, never from the command line. The account is created unverified: sign in, verify the email and set up MFA before you rely on it. It works once per database. If the connection drops, check whether the account exists before you retry. Never delete the `initial_admin_provisioning` row to run it again. To recover a lost authenticator, see `bun strata help auth:reset-mfa`.

## Health

| Path      | Answers                                                  |
| --------- | -------------------------------------------------------- |
| `/live`   | 200 while the process runs. Use it to restart.           |
| `/health` | `ok` (200) or `degraded` (503): database, Redis, schema. |
| `/ready`  | The same as JSON. Use either to admit traffic.           |

Both fail while migrations are pending. `bun strata doctor` checks the setup from the command line.

`bun strata down --retry=60` answers new requests with 503 on that host, `/live` excepted; `bun strata up` ends it. Workers and the schedule keep running.

## Recovery

Back up the database, uploaded files, the keyring and your settings, and test a restore. A rollback of code does not roll back the database.

## What goes wrong

| Message                                    | Fix                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `Production startup blocked by N problems` | It lists every one. Fix them all.                                                                             |
| `set APP_URL to the public origin`         | Set it. localhost and IP loopback addresses are refused; `http://app.localhost:PORT` works for a trial run.   |
| `Tenant host not found.`                   | The request's host is not the `APP_URL` host, or workspace 1 does not exist, see [workspaces](workspaces.md). |
| `Set KMS_ENCRYPTION_KEYRING when ...`      | Set it, see [encryption](encryption.md).                                                                      |
| `permission denied` for a table            | A role lacks a grant, see [database roles](database-roles.md).                                                |
