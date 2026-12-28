# Authorization

A policy decides what a user may do with a kind of record, and denies everything it does not
override.

```ts
// src/models/Note.ts
import { defineModel, field } from '@getstrata/framework/model';

export class Note extends defineModel({
	table: 'notes',
	fields: { id: field.number(), user_id: field.number(), body: field.string() },
}) {}
```

```ts
// src/policies/NotePolicy.ts
import { type AuthUser, isGlobalAdmin, Policy } from '@getstrata/framework/auth';

import type { Note } from '../models/Note.ts';

export default class NotePolicy extends Policy {
	override viewAny(user: AuthUser | null) {
		return user !== null;
	}

	override create(user: AuthUser | null) {
		return user !== null;
	}

	override view(user: AuthUser | null, note: Note) {
		return user !== null && note.get('user_id') === user.id;
	}

	override update(user: AuthUser | null, note: Note) {
		return this.view(user, note);
	}

	override delete(user: AuthUser | null, note: Note) {
		return this.view(user, note) || isGlobalAdmin(user);
	}
}
```

The default export of a file in `src/policies` is registered. `NotePolicy` decides for `notes`,
`AuditLogPolicy` for `audit-logs`. A `static resource` overrides the name.
`bun strata make:policy NotePolicy` writes one.

## What asks the policy

| Where                                 | Asks                               |
| ------------------------------------- | ---------------------------------- |
| `resource()` `index` / `store`        | `viewAny(user)` / `create(user)`   |
| `resource()` `show`                   | `view(user, record)`               |
| `resource()` `update`, `edit`         | `update(user, record)`             |
| `resource()` `destroy`                | `delete(user, record)`             |
| An extra resource route `archive`     | `archive(user, record)`            |
| A route with `policy`                 | The named action.                  |
| `await authorize('notes', 'view', n)` | The named action, and answers 403. |

A record the user may not see answers 404, not 403. Set `conceal: false` on the action to answer 403. `viewAny` decides for the whole list: scope the query in `index` yourself, and give the
resource an [`output`](responses.md#shape-the-json-with-output) so that models can be sent.

```ts
// src/http/controllers/NoteController.ts
import type { Context } from '@getstrata/framework/routes';

import { Note } from '../../models/Note.ts';

export class NoteController {
	index({ user, page }: Context) {
		return Note.query().where({ user_id: user.id }).paginate(page);
	}
}
```

## Your own actions

A policy can have more methods, and a route names any of them. The name is checked against the
class when the application starts. With `model`, the method gets the record as its second
parameter; a method that declares one needs such a route:

```ts
// src/policies/ReportPolicy.ts
import { type AuthUser, Policy } from '@getstrata/framework/auth';

export default class ReportPolicy extends Policy {
	export(user: AuthUser | null) {
		return user !== null;
	}
}
```

```ts
// src/routes/api.ts
import { defineRoutes, get } from '@getstrata/framework/routes';

export default defineRoutes({
	report: get('/reports/export', () => ({ ok: true }), {
		auth: 'required',
		policy: { resource: 'reports', action: 'export' },
	}),
});
```

A record action gets the record and a third argument, a `RecordPolicyContext` with the request's
`database`, so it can query memberships before it decides.

## Abilities

An ability is a name such as `products:list`. API tokens need the ability and the policy; a
browser session needs only the policy, unless the route has `ability`.

| Option on a route or resource action | Effect                            |
| ------------------------------------ | --------------------------------- |
| `ability: 'reports:read'`            | Required of every user and token. |
| `tokenAbility: 'reports:read'`       | Required of tokens only.          |
| `admin: true`                        | Platform administrators only.     |

`resource()` derives `products:list`, `:view`, `:create`, `:update` and `:delete` and members may
ask a token for them. `abilities: false` on a resource refuses tokens. A route with `auth` or a
policy and no ability refuses every token. A route with neither serves a token caller as a guest.

Give other abilities to members or administrators in a [module](application.md#modules):

```ts
// src/modules/reports/index.ts
import type { AppModule } from '@getstrata/framework/application';

export default {
	name: 'reports',
	abilities: { member: ['reports:read'] },
} satisfies AppModule;
```

In a workspace application, `workspaceGrants` in `src/config/auth.ts` gives abilities to
[workspace roles](workspace-members.md#authorize).

## Staff in an application without workspaces

A role is only `member` or `admin`. For another kind of account, add your own column to `users`
(with [a migration](migrations.md)) and read it in the policy:

```ts
// src/models/User.ts
import { defineAccountModel, field } from '@getstrata/framework/model';

export class User extends defineAccountModel({ fields: { is_staff: field.boolean() } }) {}
```

```ts
// src/policies/ProductPolicy.ts
import { type AuthUser, Policy } from '@getstrata/framework/auth';

import { User } from '../models/User.ts';

export default class ProductPolicy extends Policy {
	override async delete(user: AuthUser | null) {
		return user !== null && (await User.find(user.id))?.get('is_staff') === true;
	}
}
```

In a generated policy, change only `delete`. Give the column a `default(false)` and let only
administrators set it, with [`User.updateProfile`](models.md#accounts).

## Helpers

`isGlobalAdmin(user)`, `isWorkspaceAdmin(user)` and `currentAuthUser()` come from
`@getstrata/framework/auth`. A platform administrator has a verified email and MFA. Being one
gives no access to a workspace.

## When something fails

| Symptom                               | What to do                                                     |
| ------------------------------------- | -------------------------------------------------------------- |
| Everyone gets 403                     | The policy is not registered, or the method is not overridden. |
| `404` for a record that exists        | The policy `view` refused.                                     |
| `token_ability_missing`               | Ask for the ability when you issue the token.                  |
| Start fails: no role holds an ability | Grant it in a module or `workspaceGrants`.                     |
