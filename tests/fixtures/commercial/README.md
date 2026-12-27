# Packed storefront acceptance

From the repository root with Bun, npm, Docker, and the disposable host PostgreSQL and Redis services running, execute

```sh
bun run build:packages
sh scripts/with-host-env.sh bun scripts/verify-commercial-app.ts
```

The runner packs and installs `create-strata`, generates a React storefront, and installs the candidate Core, Bootstrap and CLI archives outside the workspace. It checks the generated layer selections and the installed package versions. The starter discovers the shop module at boot. After the first migration, the runner adds a promotion module with the installed `make:module --rls` command and applies its migration. It checks that generation preserved the starter's composition files. The installed CLI generates and checks OpenAPI and the TypeScript SDK before strict compilation, including unused-symbol checks.

The journey starts HTTP with a restricted database role and checks deployment health. Two workspaces use the same catalog IDs. A buyer views the authenticated React catalog with typed props from its controller. SDK calls browse the paginated products, check out orders, and exercise membership and promotion endpoints with workspace-scoped tokens. The promotion policy keeps active promotions from being deleted. The SDK reads a strong ETag and sends two competing edits with the same tag. One edit commits, and the other receives HTTP 412. A generated application command reports remaining stock in the selected workspace. The shop also verifies multipart image conversion and ownership, competing purchases and inventory rollback, and tenant-local Redis cache invalidation after a category change.

For account recovery, the buyer follows the signed link delivered over SMTP through the React form. Seeded credential and challenge rows verify that recovery clears the buyer's passkeys and preserves another account's credentials. The original bearer token fails and a token issued with the new password works. Real browser registration and replacement run in `tests/e2e/generatedPasskeys.test.ts`.

Checkout publishes the generated `OrderPlaced` event within the transaction that creates the order and adjusts inventory. The test cancels an order after publication and checks that both the order and its outbox delivery roll back. The outbox worker processes committed events in their workspaces and marks orders ready for notification. Each workspace scheduler dispatches the receipt job under the order lock before marking it queued. The test checks a repeated scheduler tick and one healthy Redis-backed delivery to each workspace buyer. Recovery after interruption is covered by the outbox companion check.

The runner removes its generated projects, database, roles, prefixed Redis keys and Mailpit container on exit. Scheduler completion records expire after 30 seconds. The host PostgreSQL and Redis services stay running. The migration credential is used by `db:migrate` and by the test to seed and inspect rows.

## Companion checks

- `scripts/verify-starter-outbox.ts` exercises public event publication, committed delivery, worker interruption and leased recovery against a packed RLS application.
- `scripts/verify-model-generator.ts` exercises installed model, migration, factory, seeder and resource controller generation.
- `scripts/verify-rls-resource-generator.ts` exercises generated CRUD, policy checks and workspace isolation using React sessions and API tokens against PostgreSQL.
- `scripts/verify-starter-pairwise.ts` qualifies React and API-only shapes across tenancy, authentication and driver combinations.
- `scripts/verify-starter-billing-rollback.ts --tenancy=rls --webhooks` exercises the installed billing and webhook schema boundaries. `tests/unit/bootstrap/outboundWebhooks.test.ts` checks workspace-scoped delivery metadata, and `tests/unit/stripeWebhook.test.ts` checks the inbound signing contract with synthetic fixtures.
- `tests/e2e/parallel/generatedRuntime.test.ts` covers the deployment profile using installed CLI, OpenAPI and HTTP commands. `scripts/verify-starter-readiness.ts` runs the generated onboarding flow with owned services and verifies that dependency failures prevent admission.
