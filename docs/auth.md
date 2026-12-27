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

| Setting                  | Default       | When on                                              |
| ------------------------ | ------------- | ---------------------------------------------------- |
| `model`                  | required      | Your users model.                                    |
| `guards`                 | `['session']` | `session` for browsers, `api` for tokens.            |
| `registration`           | `false`       | Anyone may register; otherwise those routes are 404. |
| `emailVerification`      | `true`        | Verification routes and `auth: 'verified'`.          |
| `mfa`                    | `true`        | Authenticator codes. Needs `KMS_ENCRYPTION_KEYRING`. |
| `passkeys`               | `false`       | [Passkeys](passkeys.md).                             |
| `github`, `oidc`, `saml` | `false`       | [Single sign-on](single-sign-on.md).                 |
| `scim`                   | `false`       | [SCIM](scim.md).                                     |
| `encryptEmail`           | `false`       | [Encrypted](encryption.md) account addresses.        |
| `workspaceGrants`        |               | [Abilities](authorization.md#abilities).             |
| `apiTokenScheme`         | `Bearer`      | The `Authorization` scheme of API tokens.            |

`registration`, `github`, `oidc`, `saml` and `scim` also accept a function of the environment.
`bun strata install <name>` switches a capability on and adds what it needs, and `--registration`
creates an application with registration on. With
workspaces, an [invitation link](workspace-members.md#invite-members) registers without it.

## Browser accounts

A React app serves `/login`, `/register`, `/forgot-password`, `/login/mfa`, `/account`,
`/account/mfa`, `/email/verify` and `/confirm-password`. The layout's sign-out button posts to
`auth.logout`.
`bun run db:seed` creates a local member, `demo@example.com` / `StrataDemo!ChangeMe`.

On `/account` a signed-in account changes its name, email and password; the last two ask for the
present password. An account that only signs in through a provider has none, and sees no such
forms.

A page that needs sign-in, or a link to `/login?redirect=/checkout`, brings the visitor back to
that path of your application.

Passwords have at least 8 characters and at most 256 bytes. A session lasts
`SESSION_TTL_SECONDS` at most (14 days by default) and ends after 2 idle hours. A password or email change, a password reset, or a suspension signs the
account out everywhere and ends its tokens and mailed links. With email verification, an email change takes effect
when the signed-in account opens the link mailed to the new address.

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

Its mails link to those `POST` addresses; redirect them to your pages:

```ts
// src/routes/api.ts
import { defineRoutes, get } from '@getstrata/framework/routes';

export default defineRoutes({
	verifyEmailPage: get('/auth/verify-email', ({ request }) =>
		Response.redirect(`https://app.example/verify${new URL(request.url).search}`),
	),
	resetPasswordPage: get('/auth/reset-password', ({ request }) =>
		Response.redirect(`https://app.example/reset${new URL(request.url).search}`),
	),
});
```

The page sends the same query with its `POST` to the host the link had, so with workspaces on
subdomains pass `new URL(request.url).host` along too; verification also needs the account's token.
List a page on another origin in `CORS_ALLOWED_ORIGINS`.

## API tokens

A token is shown once: `{ "token": "strp_...", "expires_at": "..." }`. The database keeps a hash.
It lives 30 days (`API_TOKEN_DEFAULT_EXPIRY_DAYS`). Send it as `Authorization: Bearer <token>`.

A token starts with no abilities and can only do what routes marked `token: 'identity'` allow,
such as `/api/v1/auth/me`. Ask for abilities when you issue it, such as
`["products:list", "products:view"]`. The account must hold each one, and the
[policy](authorization.md) still decides.

`POST /api/v1/auth/credentials` with `{ "password": "..." }` lists sessions and tokens. Add
`revoke` with a listed handle to end one.

## Email, reset and verification

With `MAIL_DRIVER=log` and `APP_ENV=local` or `development`, account mail is printed: open
the link from its `channel: "mail"` log line. Only the newest works.

A verification link needs its account signed in. A password reset also verifies the address and
keeps the authenticator, which an operator removes with `bun strata auth:reset-mfa`. Registration
and password-reset requests answer alike, and at once, whether the account exists; a taken
address is mailed how to sign in. A failed send is logged;
resend the link for the present address with `POST /api/v1/auth/verification-notification`, and ask
for a new address again.

## Multi-factor authentication

Every user can enrol an authenticator on `/account/mfa`. Administrators must, and must verify
their email, before their rights apply. Sign-in then asks for the six-digit code or a one-time
recovery code.

JSON clients: `POST /api/v1/auth/confirm-password` `{ password }`; then
`GET /api/v1/auth/mfa` returns `{ secret, otpauth, setupToken }`, and `POST /api/v1/auth/mfa`
with `{ code, setupToken }` returns the recovery codes. Cookies hold the confirmation in a
browser. A token or Basic client gets `{ confirmation }` and sends it as
`X-Password-Confirmation`. `POST /api/v1/auth/mfa/management` with
`{ action: "regenerate" | "disable", code }` changes them.

For a user who lost the device and codes, check their identity, then run
`bun strata auth:reset-mfa <email>`.

## Password confirmation

A route with `passwordConfirm: true` asks for the password again. The confirmation lasts
`PASSWORD_CONFIRM_TIMEOUT` seconds (3 hours).

## The first administrator

```sh
bun strata auth:provision-admin --email ops@example.com --name Ops --password-stdin < password.txt
```

The password needs 16 characters. On a disposable local database, `--local-mfa` also verifies the
email and prints the authenticator link. Production: [deployment](deployment.md).

## Secrets and limits

| Setting                       | Keep in mind                                                     |
| ----------------------------- | ---------------------------------------------------------------- |
| `SESSION_SECRET`              | 32 characters or more.                                           |
| `TOKEN_HASH_PEPPER`           | 32 or more. Changing it invalidates recovery codes and passkeys. |
| `KMS_ENCRYPTION_KEYRING`      | Encrypts MFA secrets: [encryption](encryption.md).               |
| `LOGIN_RATE_LIMIT_PER_WINDOW` | 5 per 15 minutes per address and account in production.          |

An account allows five times that across addresses, MFA codes after a passkey included; passkeys
and open sessions keep working.

Production requires `TOKEN_HASH_PEPPER` and, with the `api` guard,
`API_TOKEN_DEFAULT_EXPIRY_DAYS`. Cookies are HttpOnly and SameSite=Lax, and in production Secure
with a `__Host-` prefix. Never exempt a cookie-authenticated route from CSRF.

With the `api` guard, `AUTH_BASIC_ENABLED=true` accepts HTTP Basic (plus `x-mfa-code`). Use HTTPS
only. `AUTH_DEV_HEADERS=true` trusts identity headers in local development. Production refuses to
start with it.

Expired sessions, tokens and passkey challenges are removed by the [schedule](schedule.md).

## When something fails

| Symptom                       | What to do                           |
| ----------------------------- | ------------------------------------ |
| `invalid_credentials`         | Wrong email or password.             |
| `account_inactive`            | The account is suspended.            |
| `mfa_required`, `mfa_invalid` | Send the current code as `mfa_code`. |
| `email_unverified`            | Open the verification link.          |
| `csrf_token_mismatch`         | Fetch a new token and send again.    |
| `429`                         | Wait for the limit window.           |
