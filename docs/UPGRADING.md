# Strata upgrades

Strata 10.0.0 is the first maintained baseline. Move a pre-10 prototype to a
fresh starter and database, then port the application code and data. Some
historical npm deprecation notices, including those for `@getstrata/core` and
`create-strata` 3.8.0, 4.0.1 and 5.0.0, direct readers to 9.x. Those notices
predate this baseline. The supported in-place procedure begins at 10.0.0.

## Plan a starter comparison

From your application root, set `target_release` to the exact version of the
target generator that provides `upgrade:plan`, then run:

```sh
bunx create-strata@"$target_release" upgrade:plan
```

With a target that supports `upgrade:diff`, preview the affected files first.

```sh
bunx create-strata@"$target_release" upgrade:diff
```

The command renders the target version with your recorded features in a
temporary directory. It reports changed or missing files and paths listed
only in the previous inventory. The report includes your own edits and
formatting differences. Review each change before applying it. A previous-only
entry can be a migration that must stay in the app. The command prints paths,
ignores your runtime `.env`, leaves the app untouched and removes the temporary
tree. Use `upgrade:plan` for a persistent reference and line-by-line comparisons.

The planner reads `.strata/generator.json` and `strata.layers.json` and prints
a pinned command to create a reference app under `../strata-reference-<release>/`.
It leaves the application and its database untouched. Run the printed command
from the application root. Choose a new scratch path if you already generated a
reference there. Compare specific files with
`git diff --no-index src/config/app.ts "../strata-reference-$target_release/my-app/src/config/app.ts"`
(substitute your app name). Review runtime configuration separately because the
manifests record scaffold choices and installed capabilities.

If the target predates the planner, either manifest is missing, or the release
cannot reproduce the recorded layers, use
`bunx create-strata@"$target_release" --help` to select the options manually.
The maintained generator uses PostgreSQL, supports React or API frontends
and includes MFA and email verification.

## Move a prototype to the maintained baseline

1. Back up the old database and verify restoration in isolation. Keep the
   original application and database available while qualifying the replacement.
2. Generate a starter into a separate directory and configure a fresh database
   and separate test database. Use the generated `.bun-version`, PostgreSQL 19
   or newer and Redis 8.12 or newer if the deployment uses Redis. Restore a
   logical PostgreSQL dump into a separate staging database when an older
   server's data is needed for inspection or extraction.
3. Apply the fresh starter's migrations. Historical starters reused migration
   names with different contents. Copying starter migrations or showing that an
   old migration with the same name ran cannot establish the new schema.
   Recreate your app's schema on the new baseline with app-owned migrations.
4. Port your application code and translate existing route wrappers such as
   `kernel.wrap*` to `kernel.route(handler, options)`. Use the current starter's
   declarations as examples for authorization and tenant scope.
5. Import application data explicitly using the new schema. Map workspace and
   account identifiers and memberships before importing dependent rows.
   Qualify sign-in, authorization and credential behavior before switching
   traffic. Current browser sessions default to `<APP_KEY_PREFIX>_session`.
   Review `SESSION_COOKIE_NAME` if an existing deployment uses `strata_session`;
   choosing the same name only preserves cookie lookup. Plan to reissue
   credentials where their storage or validation has changed.

## Moving an application to a later release

1. Read the target release notes and record your current framework versions and
   generated capabilities. Update `@getstrata/core`, `@getstrata/bootstrap`,
   and `@getstrata/cli` together to the release you are qualifying. Commit the
   updated `bun.lock`. The package manifests and lockfile describe runtime
   dependencies. `strata.layers.json` and `.strata/generator.json` record
   scaffold choices and file provenance.
2. Review release-specific code changes and schema migrations. Use
   `create-strata upgrade:plan` to prepare a reference starter when a release
   changes a generated file. Merge the changes your app needs and keep your
   application's code, environment values and credentials.
3. Keep each applied migration file and its name unchanged. Apply new additive
   migrations in a disposable copy using the deployment roles. Inspect
   `bun strata migrate:status --json --check` and confirm readiness, authentication,
   background work and application tests before deploying. Test backups and
   recovery when the release changes persistent state.
4. Apply migrations with the migration owner and deploy the qualified runtime and
   worker versions. Monitor `/ready`, which uses the running code's migration
   inventory. Keep browser/worker rollout and any credential or retention changes
   consistent with the release's instructions.

Install a capability with a matching `create-strata install:<capability>` command
from the application root. The installer uses recorded scaffold provenance and
checks affected paths for developer edits before writing. Review its diff and
apply its new migrations with the application release. If the installer refuses
a modified path, use a scratch app to compare the capability and apply the relevant
changes to your file while retaining its current behavior.

## Moving from 13.x to 14.x

- Review `upgrade:diff` and the reference starter before installing new features.
  After updating all three packages, reconcile the files touched by installers
  and run `bunx create-strata@14.0.0 upgrade:adopt --apply`. Commit the inventory
  change separately. [Starter maintenance](STARTER.md#maintaining-a-generated-application)
  explains how to preserve local edits and applied migrations. Never relabel
  an old inventory by hand.
- String length rules count Unicode code points. A supplementary character counts
  once. A combining sequence can still count more than once. Registration,
  reset and profile changes require at least eight code points and at most
  256 UTF-8 bytes for new passwords. Keep password inputs exact, including
  leading and trailing spaces. Existing password proofs have a separate
  1–1,024 code point limit. Review client-side validation and refresh OpenAPI
  documents and generated SDKs. Enforce the byte limit on the server even
  when a client checks the length.
- Recheck callers that encode arrays or objects in query strings manually.
  Generated clients now follow the declared query style and explode setting.
  A required query parameter must produce a wire entry. For example, an empty
  exploded array now throws before the request is sent. URL-encoded bodies
  accept scalar fields and skip undefined properties. For structured fields
  or custom encoding, use `x-strata-raw-body: true` and supply the encoded body.
- Both forms of `defineEventListener` now participate in shutdown. Pass the
  second callback argument (`signal`) or the named handler's `context.signal`
  to cancellable work. Shutdown waits for admitted deliveries within its budget.
- Resource controllers and service injection are opt-in. Register each exposed
  action deliberately. Keep authorization policies in place when replacing
  individual routes.

## Moving from 12.x to 13.x

Custom HTML renderers that accessed `currentRequestMeta().cspNonce` must
call `currentRequestMeta().resolveCspNonce?.()` while handling the request.
The nonce is resolved on demand. Only attach it when available and never
reuse it across requests. Generated views still receive `data.cspNonce`.
On 14.x a renderer can use this public helper. It uses the request's resolver
first. The old field is only a fallback in custom rendering contexts that supply
a nonce themselves.

```tsx
import { currentCspNonce } from '@getstrata/core/http/requestMetaContext';

function InlineStyles() {
	const nonce = currentCspNonce();
	return nonce ? <style nonce={nonce}>{'body { margin: 0 }'}</style> : null;
}
```

Review [request body consumption](NATIVE-HTTP.md) when writing custom readers.

## Moving from 11.x to 12.x

- New [durable listener scaffolds](GENERATORS.md#durable-listeners) export
  `createListener`. Supply the handler when registering each listener. Existing
  application-owned `DurableListener` objects remain valid.
- Review [conditional requests](NATIVE-HTTP.md#conditional-requests). Bound
  GETs now require an explicit row-only `etag: true` or a response validator.
  Use a representation-specific validator for relations, appends or variants.
  Refresh cached validators before sending writes. Weak tags cannot satisfy
  `If-Match`. Use a fully loaded model and the action's database session for
  conditional changes. A competing writer can now produce a 412.
- Review [model serialization](ORM-REFERENCE.md). Revealing one field no
  longer restricts the rest of the instance to that field. Use explicit
  resource projections for API responses. Hidden appends no longer run.
- Inspect nested validation errors by their dotted paths. A rule runs once
  per field occurrence. Check custom defaults, client field names and any
  logic that previously relied on repeated evaluation.
- Run `bun strata migrate:status` with the target artifacts and apply
  migrations before admitting traffic. HTTP boot checks `src/db/migrations`
  by default. A missing explicitly configured directory is an error. The
  migration owner must be able to update the history table to record
  application order. Review [rollback](DATABASE.md) before downgrading.
- Explicit runtime database URLs take precedence over development connection
  defaults. Set migration and operations credentials for the selected database.
  Check the effective production mode for CLI commands as well as HTTP boot.
- Regenerate OpenAPI and review the generated SDK diff before updating
  callers. Request bodies may now be required and colliding generated names
  can change. Run the application type checker with the new client.

## Changes after 10.0.0

- Move custom account actions into the thin controller subclasses shown in the
  [authentication guide](AUTH.md#customize-account-routes). Compare the controllers
  and route files together. Keep your login page's enterprise sign-in choices
  consistent with the server's admission rules. For a custom integration,
  resolve providers with the request and workspace ID. Review the
  [workspace configuration](INTEGRATIONS.md#enterprise-account-ownership-and-workspace-configuration)
  before requiring SSO. Drain outstanding browser sign-in attempts on rollout
  and plan for users to sign in again.
- Bound record policies now return 404 on denial. Use `conceal: false` for
  resources where disclosure is deliberate. Regenerate OpenAPI and check client
  error handling. Route-level denials can still return 403.
- An RLS project now gets tenant-aware CRUD from `make:module` by default.
  `--rls` explicitly requires RLS. Check the generated policy and migration
  before enabling a resource.
- `secret: true` in the application's environment schema brings a custom
  credential under the production placeholder check. Replace development
  credentials before deploying, including defaults and connection passwords.

## The 10.0 contract

- Applications use `defineApp` for one definition of routes, stores, services and
  owned lifecycles. HTTP, workers and commands have explicit boot modes. Stop the
  application through `app.application.stop()`.
- RLS workspace routes authorize a selected workspace against active membership.
  The runtime role, migration owner and operations login have distinct privileges.
  Workspace-scoped foreign keys include the owning workspace column pair unless
  the relation explicitly documents shared ownership.
- Browser sessions and opaque API credentials have independent lifecycles. Token
  issuance requests deliberate abilities, and workspace grants come from live
  membership. Administrator privileges require verified email and enrolled MFA.
- Keep declared model fields, trusted ownership and SQL query types explicit. Use
  ordinary migrations to install application models. Read and write examples are
  in the [ORM reference](ORM-REFERENCE.md).
- Redis queues and SQL outbox processing own admission, retry and shutdown.
  Durable events are published with the business transaction and workers can
  deliver them again. Plan job draining and replay before changing persisted
  message formats or deployment credentials.
- Readiness checks the application migration inventory. The generated test
  setup uses dedicated `TEST_*` connections, and workspace/account fixtures run
  only on an explicitly enabled test boot.

See the [starter guide](STARTER.md) for generation and the [production guide](PRODUCTION.md)
for deploying the current release.
