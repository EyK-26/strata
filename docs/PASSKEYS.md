# Optional passkeys

Generate a React application with `bunx create-strata shop --passkeys --yes`.
Add `--api-tokens` for external clients or use `--frontend=api` for a token-only application.
In an existing app, run `bun strata install passkeys` in the project directory.

Set `APP_URL` to the exact browser origin, including any nonstandard port.
Use HTTPS in production and `http://localhost:3000` for local development.
The hostname is the relying party ID. The server requires this origin on
every passkey POST and rejects embedded cross-origin ceremonies. Serve API
clients through the same origin. The app installs `@simplewebauthn/server`
only when selected. The browser needs the native WebAuthn JSON methods
and a discoverable credential with user verification.

## Account access

After verifying your email, sign in with your password. On the React home
page, enter a device name and your current password, then choose **Add
passkey**. Approve the prompt on your device. You can save up to ten
passkeys. To replace one, register a second device and confirm that it works
before removing the original. Remove lost devices promptly. Review and
revoke existing sessions and API tokens separately.

Use **Sign in with passkey** on the login page. An enrolled second factor
still requires a fresh authenticator code or an unused recovery code.
Administrator permissions still require verified email and MFA enrollment.
A passkey can replace the password at sign-in only. Device changes require
a current authenticated credential, the password and any enrolled second
factor. Use password login and MFA recovery codes if your device is lost.
A signed password reset clears passkeys and pending challenges along with
normal credential revocation. Keep recovery codes stored separately.
Rotating `TOKEN_HASH_PEPPER` changes the opaque WebAuthn user handle and
invalidates previously registered passkeys and MFA recovery codes. Plan for
re-enrollment and verify the recovery path before rotation.

## The panel in your pages

The login and home pages hold `<div data-passkeys="login">` and `<div data-passkeys="manage">`,
in which `/_strata/passkeys.js` builds a form where the browser supports passkeys. In an
application that had no passkeys, `bun strata install passkeys` prints the element to add to a
signed-in page when none holds the manage panel. Style it
with your CSS. Replace a word with a data attribute of the element: `data-title`, `data-email`,
`data-code`, `data-login`, `data-device`, `data-password`, `data-add`, `data-rename`,
`data-remove`, `data-note`, `data-saved`, `data-empty`, `data-verify`, `data-waiting` or
`data-failed`.

## API contract

Send JSON with the real browser Origin, CSRF cookie and `X-CSRF-Token`
from `GET /api/v1/auth/csrf`. Preserve cookies across calls. Use a session
for management on React apps and the bearer token on API-only apps.
All paths below start with `/api/v1/auth/passkeys`.

| Method and suffix | Request                                                   | Result                                         |
| ----------------- | --------------------------------------------------------- | ---------------------------------------------- |
| GET               | Authenticated                                             | `devices` containing each device ID and name   |
| POST              | `{action:"options"}`                                      | Creation options                               |
| POST              | `{action:"register",name,registration,password,mfa_code}` | Updated devices                                |
| POST              | `{action:"rename",id,name,password,mfa_code}`             | Updated devices                                |
| POST              | `{action:"remove",id,password,mfa_code}`                  | Updated devices                                |
| POST /login       | `{email,mode}`                                            | Request options                                |
| POST /login       | `{email,mode,assertion,mfa_code}`                         | Session cookie or expiring identity-only token |

Omit `mfa_code` when MFA is unenrolled. Choose `mode` as `session` or
`token` depending on the installed guards. Each five-minute challenge
is scoped to the current account version, workspace and operation.
Requesting another challenge for the same account and operation replaces
the previous challenge. Always restart the ceremony after a failed attempt.
Login attempts share admission limits with password sign-in.

The following browser functions convert options into the `registration`
and `assertion` values used above.

```js
async function register(options) {
	const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
	const credential = await navigator.credentials.create({ publicKey });
	return credential.toJSON();
}

async function signIn(options) {
	const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
	const credential = await navigator.credentials.get({ publicKey });
	return credential.toJSON();
}
```

The framework's passkey routes own HTTP policy. The bootstrap `auth/passkeys`
subpath accepts the protocol library and locked account scope explicitly.
Keep verification and counter updates in the same transaction. The database
stores public keys and counter metadata. Private keys remain with users'
authenticators.
