import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import type { MigrationDatabase } from '#core/database/migrations/types';

import { authLabel, decide } from '../../packages/create-strata/src/decisions.ts';
import { parseFlags } from '../../packages/create-strata/src/flags.ts';
import { generateProject, resolveTemplateRoot } from '../../packages/create-strata/src/generate.ts';
import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { grantPostgresAppRolePrivileges } from '../../src/core/workspace/postgresAppRole';
import { installOnCheckout } from '../helpers/checkoutFramework';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { createIsolatedPostgres } from '../helpers/isolatedPostgres';

const secret = 'independent-private-bootstrap-secret';

async function exercise(
	workspaces: boolean,
	db: MigrationDatabase,
	url: string,
	directory: string,
	runtimeRole: string,
	operations?: { role: string; url: string; bypassUrl: string },
) {
	const flags = parseFlags(['admin-app', ...(workspaces ? ['--workspaces'] : []), '--yes']);

	expect(authLabel(decide(flags))).toBe('cookie');
	expect(decide(flags).workspaces).toBe(workspaces);
	const app = join(directory, 'app');

	generateProject({
		projectName: 'admin-app',
		targetDir: app,
		flags,
		templateRoot: resolveTemplateRoot(),
	});
	await installOnCheckout(app);

	const schema = createAccountSchemaMigration('0001_account_schema', { rls: workspaces });

	await schema.up(db);

	await grantPostgresAppRolePrivileges(db, {
		database: decodeURIComponent(new URL(url).pathname.slice(1)),
		role: runtimeRole,
		rls: workspaces,
	});

	if (operations) {
		await db.unsafe(`GRANT USAGE ON SCHEMA public TO ${operations.role}`);
		await db.unsafe(
			`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${operations.role}`,
		);
		await db.unsafe(`GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO ${operations.role}`);
	}

	if (workspaces) {
		await db.unsafe("INSERT INTO workspaces (slug) VALUES ('approved')");
	}

	const users = 'users';

	const claims = 'initial_admin_provisioning';

	// Negative cases observe the cause behind the command's redacted failure; the
	// other runs go through the command line itself.
	await Bun.write(
		join(app, 'observe.ts'),
		`import { runInitialAdminCommand } from ${JSON.stringify(join(import.meta.dir, '../../packages/strata-framework/cli/initialAdmin.ts'))};
import { commandInput } from ${JSON.stringify(join(import.meta.dir, '../helpers/commandLine.ts'))};
import { buildApplication } from "#bootstrap/application";
import definition from "./src/app.ts";
const { accountCommands } = await buildApplication(definition, { root: import.meta.dir });
const environment = Object.freeze({ ...process.env });
const { options } = commandInput("auth:provision-admin", process.argv.slice(2));
const given = {
  email: String(options.email),
  name: String(options.name),
  workspace: options.workspace === undefined ? undefined : String(options.workspace),
  localMfa: options["local-mfa"] === true,
};
await runInitialAdminCommand(given, {
  workspaceRequired: accountCommands.workspaceRequired,
  provision: async (input) => {
    try { await accountCommands.provisionInitialAdmin(input, environment); }
    catch (error) {
      const messages: string[] = [];
      const pending: unknown[] = [error];
      for (let seen = 0; pending.length && seen < 16; seen++) {
        const current = pending.shift();
        if (!(current instanceof Error)) continue;
        messages.push(current.message);
        pending.push(current.cause, ...(current instanceof AggregateError ? current.errors : []));
      }
      const message = messages.join("\\n");
      const code = message.includes("OPERATIONS_DATABASE_URL") ? "operations-configuration" :
        message.includes("startup blocked") ? "live-role" :
        message.includes("account already exists") ? "duplicate-account" :
        message.includes("admin already exists") ? "existing-admin" :
        message.includes("workspace does not exist") ? "missing-workspace" :
        message.includes("fixture failure") ? "injected-sql" :
        message.includes("one-time initial admin has already been provisioned") ? "completed-claim" : "unexpected";
      console.error("fixture.cause:" + code);
      throw error;
    }
  },
});
console.log("fixture.provisioned");`,
	);

	async function command(
		email: string,
		password = secret,
		workspace = workspaces ? '1' : undefined,
		observe = true,
		operationsUrl: string | null | undefined = operations?.url,
		runtimeUrl = url,
	) {
		const process = Bun.spawn(
			[
				'bun',
				...(observe ? ['observe.ts'] : ['node_modules/.bin/strata', 'auth:provision-admin']),
				'--email',
				email,
				'--name',
				'Initial Operator',
				'--password-stdin',
				...(workspace ? ['--workspace', workspace] : []),
			],
			{
				cwd: app,
				env: {
					PATH: globalThis.process.env.PATH,
					SESSION_SECRET: `fixture-initial-admin-session-secret-${'x'.repeat(32)}`,
					AUTH_DEV_HEADERS: 'false',
					WORKSPACE_DEV_HEADERS: 'false',
					APP_URL: 'https://initial-admin.example.test',
					CACHE_DRIVER: 'array',
					QUEUE_DRIVER: 'sync',
					MAIL_DRIVER: 'log',
					STORAGE_DRIVER: 'local',
					MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
					TOKEN_HASH_PEPPER: `fixture-initial-admin-pepper-${'p'.repeat(32)}`,
					// The app enables MFA, so production requires the keyring. Emails stay plaintext,
					// as the generated .env.example chooses; a keyring alone would encrypt them.
					KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
					DATABASE_URL: runtimeUrl,
					APP_DATABASE_URL: runtimeUrl,
					...(operationsUrl ? { OPERATIONS_DATABASE_URL: operationsUrl } : {}),
					APP_ENV: 'production',
				},
				timeout: 10000,
				killSignal: 'SIGKILL',
				stdin: 'pipe',
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);

		process.stdin.write(`${password}\n`);
		process.stdin.end();
		const [code, stdout, stderr] = await Promise.all([
			process.exited,
			new Response(process.stdout).text(),
			new Response(process.stderr).text(),
		]);

		expect(stdout + stderr).not.toContain(password);

		return { code, stdout, stderr };
	}

	const adminLiteral = 'TRUE';

	if (workspaces) {
		const missingOperations = await command(
			'missing-operations@example.test',
			secret,
			'1',
			true,
			null,
		);

		expect(missingOperations.code).not.toBe(0);
		expect(missingOperations.stderr).toContain('fixture.cause:operations-configuration');
		expect(await db.unsafe(`SELECT id FROM ${claims}`)).toEqual([]);

		// The command's boot refuses a runtime role that can bypass row-level security.
		const bypassing = await command(
			'bypass@example.test',
			secret,
			'1',
			true,
			operations?.url,
			operations?.bypassUrl,
		);

		expect(bypassing.code).not.toBe(0);
		expect(bypassing.stderr).toContain('fixture.cause:live-role');
		expect(await db.unsafe(`SELECT id FROM ${claims}`)).toEqual([]);
	}

	// A duplicate member is never promoted; the claim rolls back with the refusal.
	await db.unsafe(
		`INSERT INTO ${users} (name,email,email_lookup,password,is_admin) VALUES ('Member','member@example.test','member@example.test','unchanged',FALSE)`,
	);
	const member = await command('MEMBER@example.test');

	expect(member.code).not.toBe(0);
	expect(member.stderr).toContain('fixture.cause:duplicate-account');
	expect(await db.unsafe(`SELECT id FROM ${claims}`)).toEqual([]);
	expect(
		(
			await db.unsafe<{ password: string }>(
				`SELECT password FROM ${users} WHERE email='member@example.test'`,
			)
		)[0]?.password,
	).toBe('unchanged');

	if (workspaces) {
		const missingWorkspace = await command('first@example.test', secret, '999');

		expect(missingWorkspace.code).not.toBe(0);
		expect(missingWorkspace.stderr).toContain('fixture.cause:missing-workspace');
		expect(await db.unsafe(`SELECT id FROM ${claims}`)).toEqual([]);
		// An existing admin in another workspace must be visible through the operations role.
		await db.unsafe("INSERT INTO workspaces (slug) VALUES ('other')");
		await db.unsafe(
			"INSERT INTO users (name,email,email_lookup,password,is_admin) VALUES ('Other','other@example.test','other@example.test','unchanged',TRUE)",
		);
		const existingAdmin = await command('first@example.test');

		expect(existingAdmin.code).not.toBe(0);
		expect(existingAdmin.stderr).toContain('fixture.cause:existing-admin');
		expect(await db.unsafe(`SELECT id FROM ${claims}`)).toEqual([]);
		await db.unsafe("DELETE FROM users WHERE email='other@example.test'");
	} else {
		await db.unsafe(
			`INSERT INTO ${users} (name,email,email_lookup,password,is_admin) VALUES ('Other','other@example.test','other@example.test','unchanged',TRUE)`,
		);
		const existingAdmin = await command('first@example.test');

		expect(existingAdmin.code).not.toBe(0);
		expect(existingAdmin.stderr).toContain('fixture.cause:existing-admin');
		expect(await db.unsafe(`SELECT id FROM ${claims}`)).toEqual([]);
		await db.unsafe(`DELETE FROM ${users} WHERE email='other@example.test'`);
	}

	// A SQL failure after claim acquisition must roll the claim back too.
	await db.unsafe(
		"CREATE FUNCTION fail_admin_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.email = 'fail@example.test' THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END $$",
	);
	await db.unsafe(
		`CREATE TRIGGER fail_admin_insert BEFORE INSERT ON ${users} FOR EACH ROW EXECUTE FUNCTION fail_admin_insert()`,
	);

	const injected = await command('fail@example.test');

	expect(injected.code).not.toBe(0);
	expect(injected.stderr).toContain('fixture.cause:injected-sql');
	expect(injected.stderr).toContain('Initial-admin provisioning failed.');
	expect(injected.stderr).not.toContain('fixture failure');
	expect(await db.unsafe(`SELECT id FROM ${claims}`)).toEqual([]);
	// A completed claim rejects admission independently of the admin account's existence.
	await db.unsafe(`INSERT INTO ${claims} (id,email) VALUES (1,$1)`, ['prior@example.test']);
	const completed = await command('blocked@example.test');

	expect(completed.code).not.toBe(0);
	expect(completed.stderr).toContain('fixture.cause:completed-claim');
	await db.unsafe(`DELETE FROM ${claims}`);
	const results = await Promise.all([
		command('first@example.test', secret, workspaces ? '1' : undefined, false),
		command('second@example.test', secret, workspaces ? '1' : undefined, false),
	]);

	expect(results.map((result) => result.code === 0).filter(Boolean)).toHaveLength(1);
	// The command reports success and redacts the loser's failure.
	expect(results.map((result) => result.stdout).join('')).toContain('Initial admin provisioned.');
	expect(results.map((result) => result.stderr).join('')).toContain(
		'The one-time initial admin has already been provisioned.',
	);
	const admins = await db.unsafe<{
		email: string;
		password: string;
		email_verified_at: unknown;
		mfa_enabled: unknown;
	}>(
		`SELECT email,password,email_verified_at,mfa_enabled FROM ${users} WHERE is_admin=${adminLiteral}`,
	);

	expect(admins).toHaveLength(1);
	expect(await Bun.password.verify(secret, admins[0]?.password ?? '')).toBe(true);
	expect(admins[0]?.email_verified_at).toBeNull();
	expect(Number(admins[0]?.mfa_enabled)).toBe(0);
	expect(await db.unsafe(`SELECT id FROM ${claims}`)).toEqual([{ id: 1 }]);

	if (workspaces) {
		expect(
			await db.unsafe(`SELECT u.workspace_ids::text AS workspaces, m.workspace_id, m.role, m.status
				FROM workspace_memberships m JOIN users u ON u.id = m.user_id WHERE u.is_admin`),
		).toEqual([{ workspaces: '{1}', workspace_id: 1, role: 'owner', status: 'active' }]);
	}

	await expect(schema.down(db)).rejects.toThrow(
		'Cannot roll back the account schema while it holds users',
	);
	// Deleting the account does not rearm the one-time provisioning command.
	await db.unsafe(`DELETE FROM ${users} WHERE is_admin=${adminLiteral}`);
	const removedAdmin = await command('third@example.test');

	expect(removedAdmin.code).not.toBe(0);
	expect(removedAdmin.stderr).toContain('fixture.cause:completed-claim');
	expect(await db.unsafe(`SELECT id FROM ${users} WHERE is_admin=${adminLiteral}`)).toEqual([]);
}

/** A fresh database owned by an administrator, plus a login role with no privileged attributes. */
async function withRestrictedPostgres(
	work: (
		database: SQL,
		runtimeUrl: string,
		role: string,
		directory: string,
		operations: { role: string; url: string; bypassUrl: string },
	) => Promise<void>,
) {
	const control = new SQL(postgresUrlOptions(process.env.MIGRATION_DATABASE_URL ?? ''));

	const isolated = await createIsolatedPostgres('b2_admin');

	const directory = await mkdtemp(join(tmpdir(), 'strata-admin-pg-'));

	const role = `admin_role_${crypto.randomUUID().replaceAll('-', '')}`;

	const password = crypto.randomUUID();

	const operationsRole = `admin_operations_${crypto.randomUUID().replaceAll('-', '')}`;

	// A runtime login that bypasses row-level security, which every RLS boot must refuse.
	const bypassRole = `admin_bypass_${crypto.randomUUID().replaceAll('-', '')}`;

	const roles: string[] = [];

	let database: SQL | undefined;

	try {
		await control.unsafe(
			`CREATE ROLE ${role} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS LOGIN PASSWORD '${password}'`,
		);
		roles.push(role);
		await control.unsafe(
			`CREATE ROLE ${operationsRole} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS LOGIN PASSWORD '${password}'`,
		);
		roles.push(operationsRole);
		await control.unsafe(
			`CREATE ROLE ${bypassRole} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS LOGIN PASSWORD '${password}'`,
		);
		roles.push(bypassRole);
		database = new SQL(postgresUrlOptions(isolated.url));
		const runtimeUrl = new URL(isolated.url);

		runtimeUrl.username = role;
		runtimeUrl.password = password;
		await database.unsafe(`GRANT CONNECT ON DATABASE ${isolated.name} TO ${role}, ${bypassRole}`);
		const runtime = new SQL(postgresUrlOptions(runtimeUrl.href));

		try {
			const [actual] = await runtime.unsafe(
				'SELECT current_user AS role,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
			);

			expect(actual).toMatchObject({ role, rolsuper: false, rolbypassrls: false });
		} finally {
			await runtime.close();
		}
		const operationsUrl = new URL(runtimeUrl);

		operationsUrl.username = operationsRole;
		const bypassUrl = new URL(runtimeUrl);

		bypassUrl.username = bypassRole;
		await work(database, runtimeUrl.href, role, directory, {
			role: operationsRole,
			url: operationsUrl.href,
			bypassUrl: bypassUrl.href,
		});
	} finally {
		await database?.close();
		await isolated.drop();

		for (const ownedRole of roles.reverse()) {
			await control.unsafe(`DROP ROLE ${ownedRole}`);
		}

		await control.close();
		await rm(directory, { recursive: true, force: true });
	}
}

test.skipIf(!process.env.MIGRATION_DATABASE_URL)(
	'auth:provision-admin enforces atomic one-time provisioning on Postgres without workspaces',
	() =>
		withRestrictedPostgres((database, url, role, directory) =>
			exercise(false, database, url, directory, role),
		),
);

test.skipIf(!process.env.MIGRATION_DATABASE_URL)(
	'auth:provision-admin keeps main restricted and provisions with a validated operations role',
	() =>
		withRestrictedPostgres((database, url, role, directory, operations) =>
			exercise(true, database, url, directory, role, operations),
		),
);
