# Strata upgrades

Strata 10 is the starting contract for maintained applications. Start a 9.x
prototype again with the matching 10.x starter and a fresh database. Copy and
test your own application code and migrations against it. Earlier prototype
packages were published with varying upgrade notices. The upgrade procedure
below begins at 10.0.0.

## Moving an application to a later release

1. Read the target release notes and record your current framework versions and
   generated capabilities. Update `@getstrata/core`, `@getstrata/bootstrap`,
   and `@getstrata/cli` together to the release you are qualifying. Commit the
   updated `bun.lock`. The package manifests and lockfile describe runtime
   dependencies. `strata.layers.json` and `.strata/generator.json` record
   scaffold choices and file provenance.
2. Review release-specific code changes and schema migrations. Compare generated
   source in a scratch directory with your application's copy when a release
   changes a starter file. Merge only the parts your app needs and keep your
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
