import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MigrationDatabase } from '@getstrata/core/database/migrations/types';
import { SQL } from 'bun';

import { compileStarterFeatures } from '../../packages/strata-starter/src/featurePlan.ts';
import {
	generateProject,
	resolveTemplateRoot,
} from '../../packages/strata-starter/src/generate.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../packages/strata-starter/src/parseArgs.ts';
import { renderInitialAdminMigration } from '../../packages/strata-starter/src/renderInitialAdmin.ts';
import { renderStarterSchemaMigration } from '../../packages/strata-starter/src/renderMigrations.ts';
import { candidatePackage } from '../../scripts/candidate-packages.ts';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { createIsolatedPostgres } from '../helpers/isolatedPostgres';
import { installGeneratedAppDependencies } from '../unit/cli/helpers';

const secret = 'independent-private-bootstrap-secret';

async function exercise(
	tenancy: 'none' | 'rls',
	db: MigrationDatabase,
	url: string,
	directory: string,
	runtimeRole: string,
	operations?: { role: string; url: string },
) {
	const rls = tenancy === 'rls';

	const layers = layersFromFlags(
		parseCreateStrataArgs([
			'admin-app',
			...(rls ? ['--tenancy', 'rls'] : []),
			'--mfa',
			'--email-verification',
			'--yes',
		]),
	);

	expect(layers.auth).toBe('cookie');
	expect(layers.tenancy).toBe(tenancy);
	const app = join(directory, 'app');

	generateProject({
		projectName: 'admin-app',
		targetDir: app,
		layers,
		templateRoot: resolveTemplateRoot(),
	});
	const manifest = await Bun.file(join(app, 'package.json')).json();

	for (const part of ['core', 'bootstrap', 'cli'] as const) {
		manifest.dependencies[`@getstrata/${part}`] = `file:${await candidatePackage(part, directory)}`;
	}

	await Bun.write(join(app, 'package.json'), JSON.stringify(manifest));
	installGeneratedAppDependencies(app);
	const evidence = process.env.STRATA_GENERATED_RUNTIME_EVIDENCE_DIR;

	const provenance = evidence
		? await mkdtemp(join(evidence, 'installed-initial-admin-'))
		: undefined;

	if (provenance) {
		await Bun.write(
			join(provenance, 'package.json'),
			await Bun.file(join(app, 'package.json')).text(),
		);
		await Bun.write(join(provenance, 'bun.lock'), await Bun.file(join(app, 'bun.lock')).text());
		const installed = Object.fromEntries(
			['core', 'bootstrap', 'cli'].map((part) => [
				part,
				createRequire(join(app, 'package.json')).resolve(`@getstrata/${part}`),
			]),
		);

		for (const path of Object.values(installed)) {
			expect(path.startsWith(join(app, 'node_modules/'))).toBe(true);
		}

		await Bun.write(join(provenance, 'resolved.json'), JSON.stringify({ app, installed }, null, 2));
	}

	await Bun.write(
		join(app, 'schema.ts'),
		renderStarterSchemaMigration(compileStarterFeatures(layers)),
	);
	await Bun.write(
		join(app, 'claim.ts'),
		renderInitialAdminMigration(compileStarterFeatures(layers)) ?? '',
	);
	const schema = (await import(join(app, 'schema.ts'))).default;

	const claim = (await import(join(app, 'claim.ts'))).default;

	await schema.up(db);
	await claim.up(db);

	await db.unsafe(`GRANT USAGE ON SCHEMA public TO ${runtimeRole}`);
	await db.unsafe(
		`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${runtimeRole}`,
	);
	await db.unsafe(`GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO ${runtimeRole}`);

	if (operations) {
		await db.unsafe(`GRANT USAGE ON SCHEMA public TO ${operations.role}`);
		await db.unsafe(
			`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${operations.role}`,
		);
		await db.unsafe(`GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO ${operations.role}`);
	}

	if (rls) {
		await db.unsafe("INSERT INTO tenant (slug) VALUES ('approved')");
	}

	const users = 'users';

	const claims = 'initial_admin_provisioning';

	// Only negative cases observe failures before the real CLI redacts their payloads.
	const commandSource = await Bun.file(join(app, 'src/cli/initialAdmin.ts')).text();

	if (provenance) {
		await Bun.write(join(provenance, 'initialAdmin.original.ts'), commandSource);
	}

	const observedSource = commandSource
		.replace('from "@getstrata/cli/initialAdmin"', 'from "../../observeInitialAdmin.ts"')
		.replace(
			`await db.execute({text:"INSERT INTO ${claims}`,
			`console.error("fixture.stage:claim");\n          await db.execute({text:"INSERT INTO ${claims}`,
		)
		.replace(
			`await db.execute({text:"INSERT INTO ${users} (`,
			`console.error("fixture.stage:user-insert");\n          await db.execute({text:"INSERT INTO ${users} (`,
		);

	expect(observedSource).not.toBe(commandSource);

	if (provenance) {
		await Bun.write(join(provenance, 'initialAdmin.observed.ts'), observedSource);
	}

	await Bun.write(join(app, 'src/cli/observedInitialAdmin.ts'), observedSource);
	await Bun.write(
		join(app, 'observeInitialAdmin.ts'),
		`
import { runInitialAdminCommand as realCommand, type InitialAdminOptions } from "@getstrata/cli/initialAdmin";
export async function runInitialAdminCommand(args:string[],options:InitialAdminOptions) {
  return realCommand(args,{...options,provision:async input=>{
    try { await options.provision(input); }
    catch(error) {
      const messages:string[]=[];
      let current:unknown=error;
      for(let depth=0;depth<8 && current instanceof Error;depth++) {
        messages.push(current.message);
        current=current.cause;
      }
      const message=messages.join("\\n");
      const code=message.includes("OPERATIONS_DATABASE_URL")?"operations-configuration":
        message.includes("account already exists")?"duplicate-account":
        message.includes("admin already exists")?"existing-admin":
        message.includes("tenant does not exist")?"missing-tenant":
        message.includes("fixture failure")||message.includes("constraint 'fail'")||message.includes("_fail")?"injected-sql":
        /UNIQUE constraint failed|duplicate key|Duplicate entry/i.test(message)?"unique-conflict":
        message.includes("Production startup blocked")?"startup-secrets":"unexpected";
      console.error("fixture.cause:"+code);
      throw error;
    }
  }});
}`,
	);

	if (provenance) {
		await Bun.write(
			join(provenance, 'observeInitialAdmin.ts'),
			await Bun.file(join(app, 'observeInitialAdmin.ts')).text(),
		);
	}

	await Bun.write(
		join(app, 'run.ts'),
		'const { initialAdminCommand } = await import(process.env.FIXTURE_OBSERVE_FAILURE === "true" ? "./src/cli/observedInitialAdmin.ts" : "./src/cli/initialAdmin.ts"); await initialAdminCommand(...process.argv.slice(2));',
	);
	async function command(
		email: string,
		password = secret,
		tenant = rls ? '1' : undefined,
		observe = true,
		operationsUrl: string | null | undefined = operations?.url,
	) {
		const process = Bun.spawn(
			[
				'bun',
				'run.ts',
				'--email',
				email,
				'--name',
				'Initial Operator',
				'--password-stdin',
				...(tenant ? ['--tenant', tenant] : []),
			],
			{
				cwd: app,
				env: {
					PATH: globalThis.process.env.PATH,
					FIXTURE_OBSERVE_FAILURE: String(observe),
					SESSION_SECRET: `fixture-initial-admin-session-secret-${'x'.repeat(32)}`,
					AUTH_DEV_HEADERS: 'false',
					TENANT_DEV_HEADERS: 'false',
					APP_URL: 'https://initial-admin.example.test',
					FRONTEND_MODE: 'api',
					CACHE_DRIVER: 'array',
					QUEUE_DRIVER: 'sync',
					MAIL_DRIVER: 'log',
					MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
					TOKEN_HASH_PEPPER: `fixture-initial-admin-pepper-${'p'.repeat(32)}`,
					// The app enables MFA, so production requires the keyring. Emails stay plaintext,
					// as the generated .env.example chooses; a keyring alone would encrypt them.
					KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
					FEATURE_FIELD_ENCRYPTION: 'false',
					DATABASE_URL: url,
					APP_DATABASE_URL: url,
					...(operationsUrl ? { OPERATIONS_DATABASE_URL: operationsUrl } : {}),
					DB_CONNECTION: 'pgsql',
					TENANCY_DRIVER: tenancy,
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

	const ph = '$1';

	if (rls) {
		const missingOperations = await command(
			'missing-operations@example.test',
			secret,
			'1',
			true,
			null,
		);

		expect(missingOperations.code).not.toBe(0);
		expect(missingOperations.stderr).toContain('fixture.cause:operations-configuration');
		expect(missingOperations.stderr).not.toContain('fixture.stage:claim');
		expect(await db.unsafe(`SELECT id FROM ${claims}`)).toEqual([]);
	}

	// A duplicate member is never promoted; the claim rolls back with the refusal.
	await db.unsafe(
		`INSERT INTO ${users} (name,email,email_lookup,password,is_admin${rls ? ',tenant_id' : ''}) VALUES ('Member','member@example.test','member@example.test','unchanged',${rls ? 'FALSE,1' : 'FALSE'})`,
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

	if (rls) {
		const missingTenant = await command('first@example.test', secret, '999');

		expect(missingTenant.code).not.toBe(0);
		expect(missingTenant.stderr).toContain('fixture.cause:missing-tenant');
		expect(await db.unsafe(`SELECT id FROM ${claims}`)).toEqual([]);
		// An existing admin in another tenant must be visible through the operations role.
		await db.unsafe("INSERT INTO tenant (slug) VALUES ('other')");
		await db.unsafe(
			"INSERT INTO users (name,email,email_lookup,password,is_admin,tenant_id) VALUES ('Other','other@example.test','other@example.test','unchanged',TRUE,2)",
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
	expect(injected.stderr).toContain('fixture.stage:user-insert');
	expect(injected.stderr).toContain('fixture.cause:injected-sql');
	expect(await db.unsafe(`SELECT id FROM ${claims}`)).toEqual([]);
	// A completed claim rejects admission independently of the admin account's existence.
	await db.unsafe(`INSERT INTO ${claims} (id,email) VALUES (1,${ph})`, ['prior@example.test']);
	const completed = await command('blocked@example.test');

	expect(completed.code).not.toBe(0);
	expect(completed.stderr).toContain('fixture.stage:claim');
	expect(completed.stderr).toContain('fixture.cause:unique-conflict');
	await db.unsafe(`DELETE FROM ${claims}`);
	const results = await Promise.all([
		command('first@example.test', secret, rls ? '1' : undefined, false),
		command('second@example.test', secret, rls ? '1' : undefined, false),
	]);

	expect(results.map((result) => result.code === 0).filter(Boolean)).toHaveLength(1);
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

	if (rls) {
		expect(
			await db.unsafe(`SELECT m.tenant_id, m.role, m.status FROM workspace_memberships m
				JOIN users u ON u.id = m.user_id WHERE u.is_admin`),
		).toEqual([{ tenant_id: 1, role: 'owner', status: 'active' }]);
	}

	await expect(claim.down(db)).rejects.toThrow('Cannot discard');
	// Deleting the account does not rearm the one-time provisioning command.
	await db.unsafe(`DELETE FROM ${users} WHERE is_admin=${adminLiteral}`);
	const removedAdmin = await command('third@example.test');

	expect(removedAdmin.code).not.toBe(0);
	expect(removedAdmin.stderr).toContain('fixture.stage:claim');
	expect(removedAdmin.stderr).toContain('fixture.cause:unique-conflict');
	expect(await db.unsafe(`SELECT id FROM ${users} WHERE is_admin=${adminLiteral}`)).toEqual([]);
}

/** A fresh database owned by an administrator, plus a login role with no privileged attributes. */
async function withRestrictedPostgres(
	work: (
		database: SQL,
		runtimeUrl: string,
		role: string,
		directory: string,
		operations: { role: string; url: string },
	) => Promise<void>,
) {
	const control = new SQL(postgresUrlOptions(process.env.MIGRATION_DATABASE_URL ?? ''));

	const isolated = await createIsolatedPostgres('b2_admin');

	const directory = await mkdtemp(join(tmpdir(), 'strata-admin-pg-'));

	const role = `admin_role_${crypto.randomUUID().replaceAll('-', '')}`;

	const password = crypto.randomUUID();

	const operationsRole = `admin_operations_${crypto.randomUUID().replaceAll('-', '')}`;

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
		database = new SQL(postgresUrlOptions(isolated.url));
		const runtimeUrl = new URL(isolated.url);

		runtimeUrl.username = role;
		runtimeUrl.password = password;
		await database.unsafe(`GRANT CONNECT ON DATABASE ${isolated.name} TO ${role}`);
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
		await work(database, runtimeUrl.href, role, directory, {
			role: operationsRole,
			url: operationsUrl.href,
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
	'generated initial-admin command enforces atomic one-time provisioning on Postgres without tenancy',
	() =>
		withRestrictedPostgres((database, url, role, directory) =>
			exercise('none', database, url, directory, role),
		),
	25_000,
);

test.skipIf(!process.env.MIGRATION_DATABASE_URL)(
	'generated initial-admin command keeps main restricted and provisions with a validated operations role',
	() =>
		withRestrictedPostgres((database, url, role, directory, operations) =>
			exercise('rls', database, url, directory, role, operations),
		),
	25_000,
);
