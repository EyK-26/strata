# Bun runtime

The published framework packages and generated applications require Bun **>=1.5.0**,
the version in `.bun-version`. This is a minimum: later patch, minor and major releases are
accepted. Generated applications take the Bun types (`@types/bun` and the `bun-types`
override) at `~1.5.0`, the pinned minor, and their other dependencies at caret ranges. The
repository, CI and generated Docker stages pin the tested toolchain, **1.5.0**, exactly.
`bun run verify:versions` fails when a published `engines.bun` range or package README
names another minimum. The built `@getstrata/core` and `@getstrata/bootstrap` files and the
`strata` CLI refuse to load on an older Bun, naming the minimum and the running version.

Changing a runtime pin requires validation against PostgreSQL,
HTTP, streaming and image APIs. Installing a framework update does not rewrite an
existing application's runtime pin, Dockerfile or frontend lockfile. Update those
files deliberately and run the application's tests. External providers and managed
poolers need their own compatibility checks.
