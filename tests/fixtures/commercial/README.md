# Packed storefront acceptance

From the repository root with Bun, npm, Docker, and the disposable host PostgreSQL and Redis services running, execute

```sh
bun run build:packages
sh scripts/with-host-env.sh bun scripts/verify-commercial-app.ts
```

The runner packs and installs `create-strata`, generates a React storefront, and installs the candidate Core, Bootstrap and CLI archives outside the workspace. The starter discovers the shop module at boot. After the first migration, the runner adds a promotion module with the installed `make:module --rls` command and applies its migration. It checks that the generator preserved the starter's composition files, compiles with unused-symbol checks, and generates and checks OpenAPI from the installed routes.

The journey starts HTTP with a restricted database role and checks deployment health. Two workspaces use the same catalog IDs. Workspace members browse through paginated models and category relationships. A workspace administrator enrolls MFA in a browser session, uses a scoped token to suspend and resume a buyer, and exercises the later module's create, list, view, update and delete routes. The promotion policy keeps active promotions from being deleted. The shop also verifies multipart image conversion and ownership, competing purchases and inventory rollback, and tenant-local Redis cache invalidation after a category change.

For account recovery, the buyer follows the signed link delivered over SMTP through the React form. Seeded credential and challenge rows verify that recovery clears the buyer's passkeys and preserves another account's credentials. The original bearer token fails and a token issued with the new password works. Real browser registration and replacement run in `tests/e2e/generatedPasskeys.test.ts`.

Each workspace scheduler explicitly dispatches immediately under the order lock before marking the receipt queued. The test checks order ownership, cross-workspace checkout and upload denial, and thumbnail isolation. Delivery can repeat after a crash between enqueue and commit. The test checks a repeated scheduler tick and one healthy delivery to each workspace buyer, leaving crash recovery and downstream deduplication to separate qualification.

The runner removes its generated projects, database, roles, prefixed Redis keys and Mailpit container on exit. Scheduler completion records expire after 30 seconds. The host PostgreSQL and Redis services stay running. The migration credential is used by `db:migrate` and by the test to seed and inspect rows.

## Companion checks

- `scripts/verify-starter-outbox.ts` exercises public event publication, committed delivery, worker interruption and leased recovery against a packed RLS application.
- `scripts/verify-starter-billing-rollback.ts --tenancy=rls --webhooks` exercises the installed billing and webhook schema boundaries. `tests/unit/bootstrap/outboundWebhooks.test.ts` checks workspace-scoped delivery metadata, and `tests/unit/stripeWebhook.test.ts` checks the inbound signing contract with synthetic fixtures.
- `tests/e2e/generatedRuntime.test.ts` covers the deployment profile using installed CLI, OpenAPI and HTTP commands. `scripts/verify-starter-readiness.ts` runs the generated onboarding flow with owned services and verifies that dependency failures prevent admission.
