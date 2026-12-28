# Passkeys

Users sign in with a passkey instead of a password. Turn it on:

```sh
bun strata install passkeys
```

That adds `@simplewebauthn/server` and sets `passkeys: true` in `src/config/auth.ts`. A new app
takes `bunx create-strata shop --passkeys`.

Set `APP_URL` to the exact origin people type, with the port; [workspace](workspaces.md) subdomains of
it work too. Use HTTPS in production;
`http://localhost:3000` works locally. The host name binds every passkey to your site, so
changing it makes existing passkeys useless.

## The panel

The generated login page holds `<div data-passkeys="login">` and the home page
`<div data-passkeys="manage">`. The script `/_strata/passkeys.js` builds the forms in them. In an
application without them, `install` prints the element to add to a signed-in page. Style them
with your CSS. The panel speaks the visitor's [language](language.md). A data attribute, such as
`data-add="Add this device"`, replaces a text in every language
(`data-title`, `data-email`, `data-code`, `data-login`, `data-device`, `data-password`,
`data-rename`, `data-remove`, `data-note`, `data-saved`, `data-empty`, `data-verify`,
`data-waiting`, `data-failed`).

## How users use it

1. Sign in with a password, after verifying the email.
2. Enter a device name and the password, and choose **Add passkey**.
3. Next time, choose **Sign in with passkey**.

A user keeps up to ten passkeys. Register a second one before removing the first. A passkey
replaces the password only: an enrolled user still enters a code, and administrators still need
MFA. A password reset removes all passkeys.

## The API

For your own client, send JSON from the same origin. A browser session client also sends the CSRF
token, see [sign-in](auth.md#json-clients). All paths start with `/api/v1/auth/passkeys`.

| Request       | Body                                                              | Answer                                  |
| ------------- | ----------------------------------------------------------------- | --------------------------------------- |
| `GET`         |                                                                   | `devices`                               |
| `POST`        | `{ action: "options" }`                                           | Creation options                        |
| `POST`        | `{ action: "register", name, registration, password, mfa_code? }` | Devices                                 |
| `POST`        | `{ action: "rename", id, name, password, mfa_code? }`             | Devices                                 |
| `POST`        | `{ action: "remove", id, password, mfa_code? }`                   | Devices                                 |
| `POST /login` | `{ email, mode }`                                                 | Request options                         |
| `POST /login` | `{ email, mode, assertion, mfa_code? }`                           | A session, or a token without abilities |

A wrong password or code on `POST` is answered as at [sign-in](auth.md#json-clients). A session
without a password gets 423 until it confirms. `POST /login` answers every refusal within its
limit with the same 422, a missing code too, so offer a code field.

`mode` is `session` or `token`. A challenge lasts five minutes; start again after a failure.

In the browser, `PublicKeyCredential.parseCreationOptionsFromJSON` and
`parseRequestOptionsFromJSON` take the options, and `credential.toJSON()` makes `registration`
and `assertion`.

## When something fails

| Symptom                          | What to do                                                              |
| -------------------------------- | ----------------------------------------------------------------------- |
| Every passkey request is refused | The address bar must show `APP_URL`, or a workspace subdomain of it.    |
| No passkey button                | The browser needs WebAuthn and a secure context (HTTPS or `localhost`). |
| Old passkeys stopped working     | `TOKEN_HASH_PEPPER` or the host name changed. Register them again.      |
