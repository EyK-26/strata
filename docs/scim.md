# SCIM

SCIM lets a directory such as Entra or Okta create, update and suspend your users.

```sh
bun strata install scim
```

A new app takes `bunx create-strata shop --scim`. This sets `scim: true` in `src/config/auth.ts`
and serves SCIM 2.0 at `/scim/v2`. Give the provider that URL and a bearer token.

## Tokens

| Setting              | Value                                     |
| -------------------- | ----------------------------------------- |
| `SCIM_BEARER_TOKEN`  | The token of workspace 1.                 |
| `SCIM_TENANT_TOKENS` | `2:secret,7:secret` for other workspaces. |

Without workspaces, only workspace 1 exists. Use at least 32 random characters per production
token. Restart after changing one. Keep each token in your secrets; anyone with it manages that
workspace's users.

## What is supported

Users: create, get, list, replace, patch and delete. `/ServiceProviderConfig`, `/Schemas` and
`/ResourceTypes` describe it. Groups, Bulk and `Me` answer 404, so turn group push off in the
provider.

`GET /scim/v2/Users` filters with `eq` on `userName`, `emails.value`, `externalId` and `id`, and
pages with `startIndex` and `count` (200 at most). Use `If-Match` with the returned entity tag
for conditional writes.

Create a user with curl:

```sh
curl -X POST https://app.example.com/scim/v2/Users \
  -H "Authorization: Bearer $SCIM_BEARER_TOKEN" -H "Content-Type: application/scim+json" \
  -d '{"schemas":["urn:ietf:params:scim:schemas:core:2.0:User"],"userName":"ada@example.com","active":true}'
```

The email is the primary entry of `emails`, else the `work` entry, else the first, else a
`userName` that is an email. Attributes such as `department` are accepted and not stored.

## What happens to accounts

- `active: false` suspends the account: its sessions, tokens and mailed links end, in every workspace.
  `active: true` lets the user sign in again with a new credential.
- A changed email removes the verification and ends them too.
- `DELETE` suspends the account and hides it, and keeps its identity reserved. Suspend users who
  may come back.
- SCIM sees only accounts its workspace created. An email that another account uses answers
  `409 uniqueness`, which tells your provisioning administrator that the address is taken.

An account that SCIM creates has no password. Let the user sign in through
[single sign-on](single-sign-on.md) or reset the password. A SCIM `externalId` does not link a
single sign-on identity.

## When something fails

| Symptom                     | What to do                                               |
| --------------------------- | -------------------------------------------------------- |
| `401`                       | Check the token and the workspace id it is for.          |
| `404` on groups             | Turn group provisioning off.                             |
| `409 uniqueness`            | The email, `userName` or `externalId` is already in use. |
| `412`                       | Fetch the user again for a new tag.                      |
| `500`, `503`                | Read the logged cause; `503` means the database is down. |
| Start fails naming `SCIM_*` | Set a token. Without workspaces, name only workspace 1.  |
