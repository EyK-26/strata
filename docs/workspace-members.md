# Members and access

Who may do what in a [workspace](workspaces.md), and how people join.

## Who may call a route

On a workspace's host, the route's `auth` decides:

| `auth`                       | Signed out | Member      | Signed in, not a member |
| ---------------------------- | ---------- | ----------- | ----------------------- |
| none                         | Served     | As a member | Served as if signed out |
| `'account'`                  | 401        | As a member | Served, with no role    |
| `'required'` or `'verified'` | 401        | As a member | 403                     |

Pages ask signed-out visitors to sign in instead. Suspended and removed members are non-members.

- Without `auth`, `visitor` is `null` for a non-member and reading `user` answers 403. Do not send a `null` `visitor` to `/login`, as they may be signed in: declare `auth` instead.
- An account is one person across all workspaces, so `'account'` admits anyone registered anywhere. To accept only members of the current workspace in an input, use [`activeWorkspaceMember()`](validation.md).
- On `'account'`, a non-member has no `role` or abilities. Use it for what any reader may do. Their email may be unverified: a [policy](authorization.md) can check `user.emailVerifiedAt`.
- Every member's `user.role` is `'member'`, owners included: ask `isWorkspaceAdmin(user)` for more.
- An `ability` comes from a role, so it needs `'required'`. A token with abilities works only in its own workspace, except on `/api/v1/auth` account routes.

## List the members

`services.workspaces.members({ after, limit })` returns a page of the current workspace's members:
`{ id, name, email, role, status, active }`. `status` is `invited`, `active` or `suspended`;
`active` is false for a disabled account. A page has 100 members (`limit`: up to 1,000) by id; the next
starts `after` its last id. `member(id)` returns one or `null`. Both throw outside a workspace and check no
permissions, so protect the route.

A query on `users` finds present members only: store the name in a row that keeps history.

A [job](jobs.md#jobs-in-a-workspace) that mails a member keeps the id, not the address, and needs
`workspaceScope: "database"`. In `handle`, read `services.workspaces.member(id)`, and mail only if
`active` is true, `status` is `active` and there is an `email`.

## Create workspaces and members

```sh
bun strata workspace:create acme --owner you@acme.test
```

The owner must be an existing account ([the first one](deployment.md#first-administrator)).

Members are `member`, `admin` or `owner`. Owners and administrators need a verified email and MFA. Until then their rights answer 403 `ability_withheld`, naming what is missing.

### Create your own workspace

A signed-in account creates one in the app, here with `workspaces.subdomains`:

```tsx
// resources/js/pages/new-workspace.tsx
import { Form, useForm } from '@getstrata/framework/react';

export const hydrate = true;

export default function NewWorkspace() {
	const form = useForm('createWorkspace', { slug: '' });

	return (
		<Form form={form}>
			<input aria-label='Address' {...form.field('slug')} />
			<p role='alert'>{form.errors.slug ?? form.errors.form}</p>
			<button type='submit'>Create workspace</button>
		</Form>
	);
}
```

```ts
// src/routes/web.ts
import type { ModuleServices } from '@getstrata/framework/application';
import { defineRoutes, get, post, view } from '@getstrata/framework/routes';
import { rule, WebFormRequest } from '@getstrata/framework/validation';

import NewWorkspace from '../../resources/js/pages/new-workspace.tsx';

class WorkspaceRequest extends WebFormRequest.rules({ slug: [rule.required(), rule.string()] }) {}

class WorkspaceController {
	constructor(private readonly services: ModuleServices) {}

	async store({ input }: { input: { slug: string } }) {
		const { url } = await this.services.workspaces.create({ slug: input.slug });
		return Response.redirect(`${url}/login`, 303);
	}
}

export default defineRoutes({
	newWorkspace: get('/workspaces/new', () => view(NewWorkspace, {}), { auth: 'account' }),
	createWorkspace: post('/workspaces', [WorkspaceController, 'store'], {
		auth: 'account',
		input: WorkspaceRequest,
	}),
});
```

The owner signs in again on the new host. Keep `Response.redirect` and `hydrate`: `redirect()` takes only paths, and a plain form cannot go to another host.

Where the app verifies emails, owners need a verified one (403 `email_unverified`): if `user.emailVerifiedAt` is empty, show a link to `/email/verify`, not the form. One account owns at most 10 workspaces (403 `workspace_limit`). A taken or reserved address, such as `www` or `admin`, is refused at `slug` with 422.

### Invite members

In a React app, `/members` (`resources/js/pages/auth/members.tsx`) does all of this for owners and administrators, except accepting.

| Request (signed in)                                                                     | Effect                                             |
| --------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `POST /api/v1/workspace/memberships` `{"action":"invite","email":"..","role":"member"}` | Records an invitation, valid 7 days, and mails it. |
| `GET /api/v1/workspace/invitations`                                                     | Lists them, 100 a page: `?after=` takes `next`.    |
| `POST .../memberships` `{"action":"revoke","email":".."}`                               | Ends one.                                          |
| `POST /api/v1/auth/workspace-invitation`                                                | The invited user accepts.                          |
| `{"action":"suspend" \| "resume" \| "remove","userId":5}`                               | Manages a member.                                  |
| `{"action":"role","userId":5,"role":"admin"}`                                           | Changes a role.                                    |

The mailed `/invitation` link is signed and proves the address. A newcomer creates a verified member account with it, even with `registration: false`. An existing account is verified when it joins through it. Without it, only verified accounts join. A [front end of its own](auth.md) posts its query to `/api/v1/auth/register` or `/api/v1/auth/workspace-invitation`. With [single sign-on](single-sign-on.md) required, sign-in creates the account.

An address is mailed at most once an hour. Invited again within it, the earlier link works.

Owners and admins manage members; only owners manage admins. Nobody changes themselves or an owner. The limit is 50 invitations per workspace per hour. Answers never reveal whether an address has an account.

## Authorize

`isWorkspaceAdmin(user)` from `@getstrata/framework/auth` passes owners and admins. `workspaceGrants` in `src/config/auth.ts` gives abilities to `member`, `admin` and `owner`, without inheritance. See [authorization](authorization.md).
