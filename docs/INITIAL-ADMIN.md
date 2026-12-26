# Initial-admin provisioning

All public starters can run `bun strata auth:provision-admin`. The operator must verify their email and enroll in MFA before receiving administrator privileges. The claim table is part of the account schema migration. An application that turns either capability off in `src/config/auth.ts` leaves `auth.initialAdmin` unset, so the command refuses before reading a password.

## Operator procedure

1. Apply migrations separately with the deployment migration owner. The generated `0002_account_schema` migration creates the claim table.
2. Keep the HTTP server and workers stopped during provisioning. For RLS, configure the restricted runtime login in `DATABASE_URL` and a separate operations login in `OPERATIONS_DATABASE_URL`. The command verifies the runtime role and uses the operations connection for the application-wide claim. Keep the command out of HTTP routes. See [database roles](TENANCY.md).
3. For RLS applications, create the approved workspace with `bun strata workspace:create <slug>` and configure its host mapping. Pass an existing positive safe-integer ID. Pass the returned workspace ID as `--tenant`. Omit the flag for applications without RLS.
4. Provide a private password from your secret manager through a pipe or an ephemeral restricted secret mount. Use a unique secret of at least 16 Unicode code points and at most 256 UTF-8 bytes. One final LF/CRLF is accepted; embedded control characters, malformed UTF-8, the published demo password and oversized inputs are refused. The command hashes new credentials with Bun’s native Argon2id implementation. Do not put the password in command arguments, shell history, repository files or application environment defaults. Interactive terminal input is refused to avoid echoing it.

For example, with an operator-only secret-manager mount:

```sh
bun strata auth:provision-admin \
  --email operator@example.test \
  --name "Initial Operator" \
  --tenant 1 \
  --password-stdin < /run/secrets/initial_admin_password
```

Replace the tenant ID with the approved existing tenant, or omit that flag for a non-tenant app. The command validates input before accessing SQL, hashes the password and runs in a command boot. The boot closes its resources on success or failure. Apply migrations separately.

The production command creates the initial unverified account. Complete verification and MFA through the application's normal flows and resume admission after checking the account. Verification-enabled apps need their normal mail service and resend flow available. Restrict the secret mount to the operator and remove it according to the secret manager's lifecycle after provisioning.

## Local development

Run migrations to create the default workspace in an empty local RLS database.
Add `--local-mfa` to the provisioning command with your private local password.
Pass `--tenant 1` for the default workspace in an RLS app. The command records a
verified account with an enrolled authenticator in the same one-time claim
transaction and prints a private `otpauth://` URI. Import it into your
authenticator and sign in with a current code. Keep the URI out of shell logs
and shared output. Production and staging refuse this option.

Use `bun run db:seed` separately after migrating for a sample member account.

## Atomic one-time claim

The command inserts singleton claim ID 1 into `initial_admin_provisioning` inside the same framework transaction as the user insert. Its primary key serializes competing provisioning commands across all tenants/processes. The command then checks for any existing admin, any case-insensitive matching account and, where applicable, the selected tenant. It inserts a new admin only when all checks pass. Existing accounts are never promoted or overwritten.

Any refusal or SQL failure rolls back both claim and account. After a successful commit, the claim records the normalized email and database timestamp and blocks subsequent provisioning, even if the account is later deleted. This is an application-global bootstrap operation, not a per-tenant admin management command. Run it before admission: the claim serializes these commands, not arbitrary custom admin writes or registration paths.

Driver errors can contain bound credentials, so the shared CLI helper reports a controlled failure without forwarding the underlying exception or its cause. A failed command exits unsuccessfully through the standard CLI. Diagnose schema, role, tenant and existing-account state through privileged administrative inspection; do not add password logging to the command.

A connection can fail after commit before the operator receives success. Inspect both the claim and account before retrying. If the claim exists, treat provisioning as committed and use normal account recovery rather than deleting it. A committed claim is preserved by ordinary rollback: the account schema's down migration refuses to run while a claim or a user exists. Binary rollback can leave the additive table in place. An explicitly destructive local `migrate:fresh` resets the whole disposable application database, including claims and users, through the framework's fresh context; production and staging reject that reset before provisioning or destructive work. Never delete a claim by itself to repeat production provisioning.

## Adoption and supported customization

`bun strata auth:provision-admin` validates its input within bounds, reports failures without credentials and calls the `accountCommands.provisionInitialAdmin` of an application whose `auth` has accounts. It writes the account directory's user columns and the transactional claim. For a custom identity schema or administrator policy, register a distinct command such as `ops:provision-admin` in `src/commands`. Built-in command names are reserved. `withDatabase` and `withWorkspace` pass a command the `accounts` helper that seeds have: it hashes the password, stores the address the way sign-in looks it up and, under RLS, adds the workspace membership. It leaves an address that already has an account as it is, and enforces no password rule of its own.

```ts
import type { NamedCommand } from '@getstrata/framework/application';

export default {
	name: 'ops:provision-admin',
	description: 'Create an administrator from a password on standard input',
	arguments: [{ name: 'email', description: 'The address of the account' }],
	async run({ args, withDatabase }) {
		const password = (await Bun.stdin.text()).replace(/\r?\n$/, '');

		await withDatabase((_database, accounts) =>
			accounts.create({ email: args.email!, password, attributes: { is_admin: true } }),
		);
	},
} satisfies NamedCommand;
```

`withDatabase` is no transaction: an account stays when a later step of the command fails. In an RLS application, take the workspace as an argument and use `withWorkspace(id, (database, accounts) => ...)`, which is one. There the account joins the workspace with the role `member`; `auth:provision-admin` makes it the `owner`. If an application's deployment is invitation-only or uses external identity, supply its appropriate administrative flow instead of creating a password account.

Demo seeds stay development-only. This command does not audit, disable or rotate accounts already present in the database. Additional administrators, lost-admin recovery, tenant lifecycle and session/token revocation remain explicit application administration with its own authorization/audit requirements. Provisioning does not substitute for deployment security review or provider qualification.
