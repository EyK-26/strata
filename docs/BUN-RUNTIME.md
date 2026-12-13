# Bun runtime

The published framework packages support Bun **>=1.4.4**. Generated applications
require Bun **>=1.4.5** for the runtime and Bun types. The repository, CI and
generated Docker stages pin the tested version, **1.4.5**.

Changing a runtime pin requires validation against the supported database engines,
HTTP, streaming and image APIs. Installing a framework update does not rewrite an
existing application's runtime pin, Dockerfile or frontend lockfile. Update those
files deliberately and run the application's tests. External providers and managed
poolers need their own compatibility checks.
