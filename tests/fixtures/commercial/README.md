# Packed storefront acceptance

From the repository root with Bun, npm, Docker, and the disposable host PostgreSQL and Redis services running, execute

```sh
bun run build:packages
sh scripts/with-host-env.sh bun scripts/verify-commercial-app.ts
```

The runner packs and installs `create-strata`, generates a fresh React storefront, and installs the candidate core, bootstrap and CLI archives outside the workspace. It copies the migration, shop routes and test into the new project, wires the API routes, and checks TypeScript including unused locals and parameters. The installed application imports public package entry points only.

The application test seeds two organizations with overlapping catalog IDs. It exercises workspace authorization, MFA enrollment, scoped bearer tokens, multipart image conversion, competing purchases, inventory rollback and scheduled Redis queue delivery through SMTP. It follows the signed account recovery link through the React form and checks that the original buyer token stops working. Seeded credential and challenge rows verify that recovery clears only the buyer’s passkeys. Real browser registration and replacement run in the separate WebAuthn suite. A dedicated restricted role serves HTTP requests. Migration credentials seed and inspect the database.

Each workspace scheduler explicitly dispatches immediately under the order lock before marking the receipt queued. The test checks order ownership, cross-workspace checkout and upload denial, and thumbnail isolation. Delivery can repeat after a crash between enqueue and commit. The test checks a repeated scheduler tick and one healthy delivery to each workspace buyer, leaving crash recovery and downstream deduplication to separate qualification.

The runner removes its generated projects, database, roles, Redis namespace and Mailpit container on exit. Host PostgreSQL and Redis stay running.
