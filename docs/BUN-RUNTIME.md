# Bun runtime

The published framework packages and generated applications require Bun **>=1.4.5**,
the version in `.bun-version`; generated applications also require it for the Bun types.
The repository, CI and generated Docker stages pin that tested version, **1.4.5**.
`bun run verify:versions` fails when a published `engines.bun` range or package README
names another minimum.

Changing a runtime pin requires validation against the supported database engines,
HTTP, streaming and image APIs. Installing a framework update does not rewrite an
existing application's runtime pin, Dockerfile or frontend lockfile. Update those
files deliberately and run the application's tests. External providers and managed
poolers need their own compatibility checks.
