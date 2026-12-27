# Members and access

Who may do what in a [workspace](workspaces.md), and how people get into one.

## Who may call a route

The route's `auth` decides who gets in on a workspace's host:

| `auth`                       | Signed out | Member      | Signed in, not a member |
| ---------------------------- | ---------- | ----------- | ----------------------- |
| none                         | Served     | As a member | Served as if signed out |
| `'account'`                  | 401        | As a member | Served, with no role    |
| `'required'` or `'verified'` | 401        | As a member | 403                     |

A page asks a signed-out visitor to sign in instead. Suspended and removed members count as non-members.

- Without `auth`, `visitor` is `null` for a non-member and reading `user` answers 403. Do not send a `null` `visitor` to `/login`, as they may be signed in: declare `auth` instead.
- An account is one person across all workspaces, so `'account'` admits anyone registered anywhere. To accept only members of this one in an input, use [`activeWorkspaceMember()`](validation.md).
- On `'account'`, a non-member has no `role` or abilities. Use it for what any reader may do, such as commenting, and show its link to everyone. Their email may be unverified: a [policy](authorization.md) can check `user.emailVerifiedAt`.
- Every member's `user.role` is `'member'`, owners included: ask `isWorkspaceAdmin(user)` for more.
- An `ability` comes from a role, so it needs `'required'`. An API token with abilities works only in its own workspace, except on the account routes under `/api/v1/auth`.

## List the members

`services.workspaces.members()` returns the members of the current workspace, ordered by name:
`{ id, name, email, role, status, active }`. `status` is `invited`, `active` or `suspended`;
`active` is false for a disabled account. It runs one query, in a request, job, listener,
schedule or command of a workspace, and throws outside one. It does not check who asks, so
protect the route.

A query on `users` shows only accounts that registered on this host. For lists of people, use
`members()`. Store a name with a row only where history should keep it, such as the author of a
comment.

To mail a member from a job, keep the id and look up the address. A job needs
`tenantScope: "database"`:

```ts
// src/jobs/RemindMemberJob.ts
import { defineJob } from '@getstrata/framework/queue';

export default defineJob({
	name: 'members.remind',
	tenantScope: 'database',
	async handle(payload: { userId: number }, _context, { mail, workspaces }) {
		const member = (await workspaces.members()).find(({ id }) => id === payload.userId);
		if (!member?.active || member.status !== 'active' || !member.email) return;
		await mail.send({ to: member.email, subject: 'Reminder', body: `Hello ${member.name}.` });
	},
});
```

## Members page

A React app serves `/members` (`resources/js/pages/auth/members.tsx`) to owners and
administrators: the members and open invitations, and the changes of the table below. The layout
links to it.

## Create workspaces and members

```sh
bun strata workspace:create acme --owner you@acme.test
```

The owner is an existing account; for the very first, see [deployment](deployment.md#first-administrator).

Members are `member`, `admin` or `owner`. Owners and administrators need a verified email and MFA to use their rights; until then those answer 403 `ability_withheld`, naming what is missing.

### Create your own workspace

A signed-in account creates one in the app, here with `tenants.subdomains`:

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

Where the app verifies emails, owners need a verified one (403 `email_unverified`): where `user.emailVerifiedAt` is empty, link to `/email/verify` instead of showing the form. One account owns at most 10 workspaces (403 `workspace_limit`). A taken or reserved address, such as `www` or `admin`, is refused at `slug` with 422.

### Invite members

| Request (signed in)                                                                     | Effect                                             |
| --------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `POST /api/v1/workspace/memberships` `{"action":"invite","email":"..","role":"member"}` | Records an invitation, valid 7 days, and mails it. |
| `GET /api/v1/workspace/invitations`                                                     | Lists them.                                        |
| `POST .../memberships` `{"action":"revoke","email":".."}`                               | Ends one.                                          |
| `POST /api/v1/auth/workspace-invitation`                                                | The invited user accepts.                          |
| `{"action":"suspend" \| "resume" \| "remove","userId":5}`                               | Manages a member.                                  |
| `{"action":"role","userId":5,"role":"admin"}`                                           | Changes a role.                                    |

The mailed link to `/invitation` is signed and proves the address: a newcomer creates a verified member account from it, even with `registration: false`, and joining through it verifies an existing one. Without it, only verified accounts join. API-only apps add its query to `/api/v1/auth/register` or `/api/v1/auth/workspace-invitation`. With [single sign-on](single-sign-on.md) required, sign-in creates the account.

An address is mailed at most once an hour. Inviting it again within the hour sends nothing new; the
link already mailed then works for the new invitation. An invitation that is over is deleted by the
next invitation or listing in its workspace, once an hour has passed since its mail.

Owners and admins manage members; only owners manage admins. Nobody changes themselves or an owner. Limits per hour: 50 invitations per workspace, one per address. Answers never reveal whether an address has an account.

## Authorize

`isWorkspaceAdmin(user)` from `@getstrata/framework/auth` passes owners and admins. `workspaceGrants` in `src/config/auth.ts` gives abilities to `member`, `admin` and `owner`, without inheritance. See [authorization](authorization.md).
