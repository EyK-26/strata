# Sign-in

`src/config/auth.ts` decides what accounts can do. The framework serves the routes; the pages in
`resources/js/pages/auth` are yours to change.

```ts
// src/config/auth.ts
import { defineAuth } from '@getstrata/framework/auth';

import { User } from '../models/User.ts';

export default defineAuth({
	model: User,
	guards: ['session', 'api'],
	registration: (environment) => environment.ALLOW_REGISTRATION === 'true',
});
```

| Setting                  | Default       | When on                                                                            |
| ------------------------ | ------------- | ---------------------------------------------------------------------------------- |
| `model`                  | required      | Your users model.                                                                  |
| `guards`                 | `['session']` | `session` for browsers, `api` for tokens.                                          |
| `registration`           | `false`       | Anyone may register; otherwise those routes are 404.                               |
| `emailVerification`      | `true`        | Verification routes and `auth: 'verified'`.                                        |
| `mfa`                    | `true`        | Authenticator codes. Needs `KMS_ENCRYPTION_KEYRING` ([encryption](encryption.md)). |
| `passkeys`               | `false`       | [Passkeys](passkeys.md).                                                           |
| `github`, `oidc`, `saml` | `false`       | [Single sign-on](single-sign-on.md).                                               |
| `scim`                   | `false`       | [SCIM](scim.md).                                                                   |
| `encryptEmail`           | `false`       | [Encrypted](encryption.md) account addresses.                                      |
| `workspaceGrants`        |               | [Abilities](authorization.md#abilities).                                           |
| `apiTokenScheme`         | `Bearer`      | The `Authorization` scheme of API tokens.                                          |

`registration`, `github`, `oidc`, `saml` and `scim` also accept a function of the environment.
`bun strata install <name>` switches a capability on and adds what it needs, and `--registration`
creates an application with registration on. With
workspaces, an [invitation link](workspace-members.md#invite-members) registers without it.

## Browser accounts

A React app serves `/login`, `/register`, `/forgot-password`, `/login/mfa`, `/account`,
`/account/mfa`, `/email/verify` and `/confirm-password`. `bun run db:seed` creates a [local member](getting-started.md) to sign in with.

`/account` changes the name, email and password; the last two need the present password, so
provider-only accounts lack them.

After sign-in, visitors return to the page that needed it, or to the path in
`/login?redirect=/checkout`.

Passwords have 8 characters to 256 bytes. A session lasts `SESSION_TTL_SECONDS` (default 14 days),
or 2 idle hours. A password or email change, password reset or
suspension ends all the account's sessions, tokens and mailed links. With email verification, an email change
takes effect when the signed-in account opens the link mailed to the new address.

## JSON clients

A browser client first fetches `GET /api/v1/auth/csrf`, keeps the cookie, and sends the returned
`token` as `X-CSRF-Token` on every write, with its `Origin`. Fetch a new token after sign-in and
sign-out. A client with a bearer token needs neither.

| Request                                               | Body                                                                       |
| ----------------------------------------------------- | -------------------------------------------------------------------------- |
| `POST /api/v1/auth/login` (cookie)                    | `{ email, password, mfa_code? }`                                           |
| `POST /api/v1/auth/tokens` (cookie app with `api`)    | `{ email, password, token_name, abilities?, expires_in_days?, mfa_code? }` |
| `GET /api/v1/auth/me`                                 |                                                                            |
| `POST /api/v1/auth/logout`                            |                                                                            |
| `POST /api/v1/auth/register`                          | `{ name, email, password }`                                                |
| `POST /api/v1/auth/forgot-password`                   | `{ email }`                                                                |
| `POST /api/v1/auth/reset-password` + the link's query | `{ password }`                                                             |
| `POST /api/v1/auth/verify-email` + the link's query   |                                                                            |
| `PATCH /api/v1/auth/name`                             | `{ name }`                                                                 |
| `PATCH /api/v1/auth/password`                         | `{ current_password, password }`                                           |
| `PATCH /api/v1/auth/email`                            | `{ current_password, email }`                                              |

In an API-only app, `POST /api/v1/auth/login` issues the token.

Its mails link to those `POST` addresses until `defineAuth` names your front end's pages:

```ts fragment
links: {
	resetPassword: 'https://app.example/{workspace}/reset', // the slug
	verifyEmail: 'https://app.example/{workspace}/verify',
	invitation: 'https://app.example/{workspace}/join',
},
```

`links` may be a function of the environment; production needs https. With workspaces every link needs `{workspace}`: the
query names none. The page posts the query to that workspace's API:

```ts fragment
const [, workspace] = location.pathname.split('/');
await fetch(`https://${workspace}.api.example/api/v1/auth/reset-password${location.search}`, {
	method: 'POST',
	headers,
	body,
});
```

Verification needs the account's token too; list the front end's origin in `CORS_ALLOWED_ORIGINS`.

## API tokens

A token is shown once: `{ "token": "strp_...", "expires_at": "..." }`. It lives 30 days
(`API_TOKEN_DEFAULT_EXPIRY_DAYS`). Send it as `Authorization: Bearer <token>`.

A token starts with no abilities and can only do what routes marked `token: 'identity'` allow,
such as `/api/v1/auth/me`. Ask for abilities when you issue it, such as
`["products:list", "products:view"]`. The account must hold each one, and the
[policy](authorization.md) still decides.

`POST /api/v1/auth/credentials` with `{ "password": "..." }` lists sessions and tokens. Add
`revoke` with a listed handle to end one.

## Email, reset and verification

With `MAIL_DRIVER=log` and `APP_ENV=local` or `development`, account mail is printed: open
the link from its `channel: "mail"` log line. Only the newest works.

A verification link needs its account signed in. A password reset verifies the address and
keeps the authenticator. Registration
and password-reset requests answer alike, and at once, whether the account exists; a taken
address is mailed how to sign in (at `links.signIn` if set). A failed send is logged. Resend the link with
`POST /api/v1/auth/verification-notification`. For a new address, request the email change again.

## Multi-factor authentication

Users enrol an authenticator on `/account/mfa`; sign-in then asks for its code or a recovery
code. Administrators must enrol and verify their email to use their rights.

JSON clients: `POST /api/v1/auth/confirm-password` `{ password }`; then
`GET /api/v1/auth/mfa` returns `{ secret, otpauth, setupToken }`, and `POST /api/v1/auth/mfa`
with `{ code, setupToken }` returns the recovery codes. A browser keeps the confirmation in a
cookie; a token or Basic client gets `{ confirmation }` to send as
`X-Password-Confirmation`. `POST /api/v1/auth/mfa/management` with
`{ action: "regenerate" | "disable", code }` changes them.

If a user lost the device and codes, check their identity, then run
`bun strata auth:reset-mfa <email>`.

## Password confirmation

`passwordConfirm: true` on a route asks for the password again, for `PASSWORD_CONFIRM_TIMEOUT`
seconds (3 hours).

## The first administrator

Create it with `bun strata auth:provision-admin`, see
[deployment](deployment.md#first-administrator). On a disposable local database, `--local-mfa`
also verifies the email and prints the authenticator link.

## Secrets and limits

`SESSION_SECRET` and `TOKEN_HASH_PEPPER` need 32 characters or more. Changing the pepper invalidates
API tokens, mailed reset and verification links, recovery codes and passkeys. `LOGIN_RATE_LIMIT_PER_WINDOW` is 5 per 15 minutes per address and
account in production. An account allows five times that across addresses, MFA codes after a passkey
included; passkeys and open sessions keep working.

Production requires `TOKEN_HASH_PEPPER` and, with the `api` guard,
`API_TOKEN_DEFAULT_EXPIRY_DAYS`. Session cookies are HttpOnly and SameSite=Lax, and in production Secure with a `__Host-` prefix. Never exempt a cookie-authenticated route from CSRF.

With the `api` guard, `AUTH_BASIC_ENABLED=true` accepts HTTP Basic (plus `x-mfa-code`). Use HTTPS
only. `AUTH_DEV_HEADERS=true` trusts identity headers in local development. Production refuses to
start with it.

The [schedule](schedule.md) removes expired sessions, tokens and passkey challenges.

## When something fails

| Code (status)                                                        | What to do                                  |
| -------------------------------------------------------------------- | ------------------------------------------- |
| `invalid_credentials`, `account_inactive` (422)                      | Wrong email or password; suspended.         |
| `mfa_required` (401), `mfa_invalid` (422)                            | Send the current code.                      |
| `mfa_enrollment_required` (403), `mfa_not_enabled` (409)             | Enrol one.                                  |
| `mfa_already_enabled` (409)                                          | One exists.                                 |
| `mfa_setup_expired` (422)                                            | Restart setup.                              |
| `password_confirmation_required` (423)                               | Confirm your password, then retry.          |
| `email_unverified` (403)                                             | Open the verification link.                 |
| `email_taken`, `account_exists` (409)                                | The address has an account.                 |
| `invalid_link`, `other_account` (403)                                | Ask for a new link; sign in as its account. |
| `credential_not_supported` (403)                                     | Use the session, or a route with `ability`. |
| `workspace_membership_required`, `enterprise_sign_in_required` (403) | Join it; use single sign-on.                |
| `conflict` (409)                                                     | The account changed: sign in again.         |
| `csrf_token_mismatch` (403)                                          | Fetch a new token.                          |
| `too_many_requests` (429)                                            | Wait.                                       |
