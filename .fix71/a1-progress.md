# fix71 group a1: progress checkpoint

Branch `fix71/a1`, based on origin/main 48ede999 (v7.0.0). Identity work: SCIM, SSO, field encryption.

## Item status

| Item                                            | Status | Notes                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| H1 (ext-03) SSO and unverified local accounts   | done   | Browser SSO (OIDC, SAML, GitHub) takes over an account whose email was never verified: password replaced with a random hash, MFA, passkeys, one-time tokens and sessions revoked, `auth_version` bumped, `account-claim` event. JIT users are created verified. `renderWorkflows.ts` `claimUnverifiedAccount`. Red control: verified false / auth_version 0; JIT red control: extra claim event. |
| H2 (ext-02) SCIM filter                         | done   | Anchored parser; unsupported filters return 400 `invalidFilter`. Red control: Resources returned instead of 400.                                                                                                                                                                                                                                                                                 |
| H9 (ext-09) SCIM email change                   | done   | Clears `email_verified_at`, bumps `auth_version`, records `account-email-change`. Red control: verified stayed true.                                                                                                                                                                                                                                                                             |
| H5 (ext-04) field encryption in generated apps  | done   | `users.email_lookup` (NOT NULL UNIQUE), migration `0013_user_email_lookup` with backfill and guards, `0014_encryption_rotation` plus `bun strata encryption:rotate`, account emails written through one codec (`bindEmails`). Red controls: rotation "Reason: Unencrypted field."; SCIM stored plaintext email.                                                                                  |
| M17 (ext-10) SCIM in RLS apps                   | done   | Cross-tenant and same-tenant conflicts get the same 409 `uniqueness` response. Red control: detail mismatch.                                                                                                                                                                                                                                                                                     |
| L13 (ext-11) SCIM conformance                   | done   | count=0, strict paging, 409, DELETE 404, email validation, meta.location/version/created/lastModified, ORDER BY id, If-Match 412. Red controls recorded (count0, unique, ifmatch).                                                                                                                                                                                                               |
| L14 (ext-12) SCIM throttle key                  | done   | Unresolved credentials are throttled by client address. Red control: guesses all 200.                                                                                                                                                                                                                                                                                                            |
| L17 rotation doc and error cause                | done   | Complete script in docs/ENCRYPTION-ROTATION.md; `RotationFailure` keeps `cause`. Red controls recorded.                                                                                                                                                                                                                                                                                          |
| L18 SCIM security events, append-only audit_log | done   | Provisioning, suspension, reactivation, deletion and auth-failure events; runtime role loses UPDATE/DELETE on audit_log (keeps UPDATE(exported_at) without RLS); docs/AUDIT.md. Red controls: events [] ; `Expected "42501" Received null`.                                                                                                                                                      |

## Fixtures

Done. Every test and verify fixture that writes or finds users now goes through `email_lookup`.
Where the fixture's keyring encrypts emails, it uses the app's `accounts.bindEmails` codec.
The security e2e sets `FEATURE_FIELD_ENCRYPTION=false`, as the generated MFA `.env` does.
All affected e2e files pass. The lead runs the full release qualification on the integrated branch.

## Decisions (for the maintainer)

- M17: keep global email uniqueness; identical 409 for same- and cross-tenant conflicts.
- H1: takeover of unverified accounts on SSO; all three IdP paths treated as verified addresses.
- H5: `email_lookup` NOT NULL with no DB trigger (writes go through `emailColumns`); a keyring with
  the flag unset encrypts; turning encryption off afterwards is unsupported; 0014 rollback refuses.
- L18: non-RLS runtime keeps UPDATE(exported_at) for the exporter.
- SCIM: externalId rejected (no column); weak ETag; If-Match supported.
- Migration numbers 0013/0014 may collide with other groups.
