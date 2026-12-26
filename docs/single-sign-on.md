# Single sign-on

Users sign in with GitHub, an OpenID Connect provider or a SAML provider. This needs a React app
with the `session` guard.

```sh
bun strata install oidc     # or github, saml
```

It sets the flag in `src/config/auth.ts` and appends the settings to `.env`. A button appears on
`/login`. Set `registration: true` to create accounts on first sign-in; otherwise only linked
accounts get in, and with workspaces [invited addresses](workspace-members.md#invite-members). Where
single sign-on is required, an operator [links](#accounts-and-linking) an invited person who already
has an account.

## Settings

| Provider | Settings                                                                                    | Callback path                                        |
| -------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| GitHub   | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_REDIRECT_URI`                           | `/auth/github/callback`                              |
| OIDC     | `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`                  | `/auth/oidc/callback`                                |
| SAML     | `SAML_IDP_SSO_URL`, `SAML_IDP_CERT`, `SAML_IDP_ISSUER`, `SAML_SP_ENTITY_ID`, `SAML_ACS_URL` | ACS `/auth/saml/acs`, metadata `/auth/saml/metadata` |

Set `OAUTH_STATE_SECRET` in production. Start URLs are `/auth/github`, `/auth/oidc` and
`/auth/saml`. Link a provider's dashboard tile to them: a sign-in that starts at the provider is
refused.

A missing setting stops the server and names it. SAML also needs `@node-saml/node-saml`
(`install` adds it) and HTTPS in the browser.

## OIDC options

| Setting                                         | Use                                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `OIDC_TOKEN_AUTH_METHOD`                        | `client_secret_post` (default) or `client_secret_basic` (often Okta).                                   |
| `OIDC_ID_TOKEN_ALGORITHM`                       | `RS256` (default), `PS256` or `ES256`.                                                                  |
| `OIDC_EMAIL_CLAIM`, `OIDC_EMAIL_VERIFIED_CLAIM` | Other claim names.                                                                                      |
| `OIDC_TRUST_PROVIDER_EMAIL`                     | `true` accepts a missing `email_verified` (often Entra). Only when your directory controls the address. |
| `OIDC_RP_INITIATED_LOGOUT`                      | `true` also signs out at the provider, when it supports it.                                             |
| `OIDC_ALLOW_PRIVATE`                            | Development: allow an issuer on a private network.                                                      |

Use the tenant-specific issuer for Entra. Production requires HTTPS and a public address.

## SAML options

| Setting                                                   | Use                                                   |
| --------------------------------------------------------- | ----------------------------------------------------- |
| `SAML_WANT_RESPONSE_SIGNED`, `SAML_WANT_ASSERTION_SIGNED` | Both `true` by default. One may be `false`, not both. |
| `SAML_SUBJECT_ATTRIBUTE`                                  | A stable, unchanging attribute to identify the user.  |
| `SAML_EMAIL_ATTRIBUTE`                                    | The attribute with the email address.                 |
| `SAML_SP_PRIVATE_KEY`, `SAML_SP_CERT`                     | When the provider requires signed requests.           |

The subject must be stable. An email-format or transient NameID needs
`SAML_SUBJECT_ATTRIBUTE`. For Entra, use
`http://schemas.microsoft.com/identity/claims/objectidentifier`.

## Accounts and linking

A provider signs a user in by their stable identifier, not by their email. GitHub uses the
verified primary address. When it claims an existing unverified local account, that account loses
its password, sessions, tokens, passkeys and MFA. Enrolled users still enter an MFA code. An
account made by single sign-on has no password; a password reset sets one.

To attach an existing account to a provider's subject, write a command and check first that the
person owns both:

```ts
// src/commands/link-sso.ts
import type { NamedCommand } from '@getstrata/framework/application';

export default {
	name: 'sso:link',
	description: 'Link an account to a provider subject',
	arguments: [
		{ name: 'email', description: 'The account' },
		{ name: 'subject', description: 'The OIDC sub or SAML subject' },
	],
	async run({ args, withWorkspace }) {
		await withWorkspace('1', (_database, accounts) =>
			accounts.linkIdentity({
				email: String(args.email),
				provider: 'oidc',
				subject: String(args.subject),
			}),
		);
	},
} satisfies NamedCommand;
```

The workspace is `1` without tenancy. A SCIM `externalId` is not a subject. A wrong subject signs
the wrong person in.

The application's database role cannot remove a link. Run this as the role that owns the tables,
with the workspace id and the `users.id`:

```sql
BEGIN;
ALTER TABLE auth_external_identities NO FORCE ROW LEVEL SECURITY;
DELETE FROM auth_external_identities WHERE workspace_id = 1 AND user_id = 42;
ALTER TABLE auth_external_identities FORCE ROW LEVEL SECURITY;
COMMIT;
```

Without workspaces, run only the `DELETE`. It removes every link of the account. Sessions already
signed in stay until you raise `sessionRevision` (below).

## Per workspace

`ENTERPRISE_SSO_WORKSPACES` is a JSON object keyed by workspace id, each with `oidc` and/or `saml`
(with the same setting names), and optionally `required`, `sessionMaxAgeSeconds` and
`sessionRevision`. The top-level settings are workspace 1. An SSO session never
outlasts `SESSION_TTL_SECONDS`. Keep it in your deployment secrets.

```json
{
	"7": {
		"required": true,
		"oidc": {
			"OIDC_ISSUER": "https://identity.example.test/engineering",
			"OIDC_CLIENT_ID": "portal",
			"OIDC_CLIENT_SECRET": "<secret>",
			"OIDC_REDIRECT_URI": "https://engineering.example.test/auth/oidc/callback"
		}
	}
}
```

Give each workspace its own host name. A different issuer, client or entity id is a new set of
identities, so link again. `required: true` refuses every other sign-in method for that
workspace, including existing local sessions. Raise `sessionRevision` to end all its SSO sessions.
Without this variable, `ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS` and
`ENTERPRISE_SSO_SESSION_REVISION` do the same for your one workspace.

## When something fails

The browser returns to `/login`. Search the logs for the `auth.login` event with the request id;
its `reason` says what to check.

| Reason                                      | Check                                                           |
| ------------------------------------------- | --------------------------------------------------------------- |
| `browser-state`, `request-correlation`      | Start again on the right host; cookies must reach the callback. |
| `provider-profile`                          | Email and subject mapping.                                      |
| `provider-signature`                        | Signing certificate and what the provider signs.                |
| `provider-claims`                           | Issuer, audience, destination, clock.                           |
| `provider-unavailable`, `provider-response` | The provider is reachable and the token method matches.         |

A 403 naming a sign-in URL means the workspace requires SSO from another host.
