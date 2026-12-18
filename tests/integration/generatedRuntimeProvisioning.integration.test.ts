import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runWithSqlDialect } from '@getstrata/core/database/dialect';
import { migrateDatabase } from '@getstrata/core/database/migrations';
import { SQL } from 'bun';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../packages/strata-starter/src/generate.ts';
import { collectSpawnOutput } from '../../scripts/bun-test-output.ts';
import { candidatePackage } from '../../scripts/candidate-packages.ts';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { createOperationsRole } from '../helpers/operationsRole';
import { installQualificationNotes } from '../helpers/qualificationNotes';
import { fixtureLayers, parseFixtureArgs } from '../helpers/starterFixture.ts';
import { installGeneratedAppDependencies } from '../unit/cli/helpers';

for (const [frontend, auth, tenancy] of [
	['api', 'headers', 'none'],
	['react', 'cookie', 'none'],
	['react', 'headers', 'none'],
	['react', 'jwt', 'rls'],
	['api', 'cookie-token', 'none'],
	['api', 'headers', 'rls'],
	['api', 'token', 'none'],
	['api', 'token', 'rls'],
	['react', 'cookie-token', 'none'],
	['react', 'cookie-token', 'rls'],
	['react', 'cookie', 'rls'],
	['react', 'cookie-token-jwt', 'rls'],
] as const) {
	test.skipIf(!process.env.MIGRATION_DATABASE_URL)(
		`generated ${frontend}/${auth}/${tenancy} production/staging HTTP uses restricted credentials and independent health probes`,
		async () => {
			const dir = await mkdtemp(join(tmpdir(), 'strata-runtime-'));

			const id = crypto.randomUUID().replaceAll('-', '');

			const name = `runtime_${id}`;

			const role = `runtime_role_${id}`;

			const password = crypto.randomUUID();

			const adminUrl = process.env.MIGRATION_DATABASE_URL;

			if (!adminUrl) {
				throw new Error('Missing fixture admin URL');
			}

			const control = new SQL(postgresUrlOptions(adminUrl));

			let owner: SQL | undefined;

			let created = false;

			let roleCreated = false;

			let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

			try {
				await control.unsafe(
					`CREATE ROLE ${role} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS LOGIN PASSWORD '${password}'`,
				);
				roleCreated = true;
				await control.unsafe(`CREATE DATABASE ${name}`);
				created = true;
				const url = new URL(adminUrl);

				url.pathname = `/${name}`;
				owner = new SQL(postgresUrlOptions(url.href));

				if (tenancy === 'rls') {
					operations = await createOperationsRole(url.href);
				}

				const app = join(dir, 'app');

				// Run all six public profiles through the shipping flags. Keep the extra
				// guard-specific fixtures separate from those production defaults.
				const standard =
					frontend === 'react' ? auth === 'cookie' || auth === 'cookie-token' : auth === 'token';

				const plan = generateProject({
					projectName: 'runtime',
					targetDir: app,
					layers: fixtureLayers(
						parseFixtureArgs([
							'runtime',
							`--tenancy=${tenancy}`,
							`--frontend=${frontend}`,
							...(standard
								? auth === 'cookie-token'
									? ['--api-tokens']
									: []
								: [`--auth=${auth}`]),
							'--yes',
						]),
					),
					templateRoot: resolveTemplateRoot(),
				});

				expect(plan.layers.auth).toBe(auth);

				if (standard) {
					expect(plan.decisions.mfa).toBe(true);
					expect(plan.decisions.emailVerification).toBe(true);
					expect(plan.layers.registration).not.toBe(true);
				}

				const manifest = await Bun.file(join(app, 'package.json')).json();

				for (const part of ['core', 'bootstrap', 'cli'] as const) {
					manifest.dependencies[`@getstrata/${part}`] = `file:${await candidatePackage(part, dir)}`;
				}

				await Bun.write(join(app, 'package.json'), JSON.stringify(manifest));
				installGeneratedAppDependencies(app);
				const checked = await collectSpawnOutput(
					Bun.spawn([process.execPath, '--no-env-file', 'run', 'check'], {
						cwd: app,
						stdout: 'pipe',
						stderr: 'pipe',
						timeout: 10000,
						killSignal: 'SIGKILL',
					}),
				);

				expect({
					exit: checked.exitCode,
					output: checked.exitCode === 0 ? '' : checked.output,
				}).toEqual({ exit: 0, output: '' });

				const readme = await readFile(join(app, 'README.md'), 'utf8');

				const productionDocs = readme.slice(readme.indexOf('## Production'));

				const cookie = auth.includes('cookie');

				const session = frontend === 'react' || cookie;

				const token = auth.includes('token');

				const jwt = auth.includes('jwt');

				const protectedPaths = [
					...(cookie || token ? ['/api/v1/auth/me'] : []),
					...(token || jwt ? ['/api/user'] : []),
				];

				for (const key of [
					'DATABASE_URL',
					...(tenancy === 'rls' ? ['OPERATIONS_DATABASE_URL'] : []),
					'APP_URL',
					'AUTH_DEV_HEADERS=false',
					'MAIL_DRIVER=smtp',
					'TOKEN_HASH_PEPPER',
					session ? 'SESSION_SECRET' : 'CSRF_SECRET',
					...(auth !== 'headers' && !cookie ? ['SIGNED_URL_SECRET'] : []),
					...(token ? ['API_TOKEN_DEFAULT_EXPIRY_DAYS'] : []),
					...(jwt ? ['JWT_SECRET'] : []),
					...(standard ? ['KMS_ENCRYPTION_KEYRING'] : []),
				]) {
					expect(productionDocs, key).toContain(`\`${key}\``);
				}

				// Prove that a private development file cannot supply hidden production keys.
				await Bun.write(
					join(app, '.env'),
					[
						'SESSION_SECRET=dev-session-secret-change-me-please-32ch',
						'PRODUCTION_ENV_FILE_SENTINEL=must-not-load',
					].join('\n'),
				);
				const evidence = process.env.STRATA_GENERATED_RUNTIME_EVIDENCE_DIR;

				const provenance = evidence
					? await mkdtemp(join(evidence, 'installed-runtime-provisioning-'))
					: undefined;

				if (provenance) {
					await Bun.write(
						join(provenance, 'package.json'),
						await Bun.file(join(app, 'package.json')).text(),
					);
					await Bun.write(
						join(provenance, 'bun.lock'),
						await Bun.file(join(app, 'bun.lock')).text(),
					);
					const installed = Object.fromEntries(
						['core', 'bootstrap', 'cli'].map((part) => [
							part,
							createRequire(join(app, 'package.json')).resolve(`@getstrata/${part}`),
						]),
					);

					for (const path of Object.values(installed)) {
						expect(path.startsWith(join(app, 'node_modules/'))).toBe(true);
					}

					await Bun.write(
						join(provenance, 'resolved.json'),
						JSON.stringify({ app, installed }, null, 2),
					);
				}

				const schema = (await import(join(app, 'src/db/migrations/0001_starter_schema.ts')))
					.default;

				const qualificationMigration = await installQualificationNotes(app, tenancy);

				const qualification = (await import(qualificationMigration)).default;

				const migrationDatabase = owner;

				await runWithSqlDialect('pgsql', () =>
					migrateDatabase(migrationDatabase, [schema, qualification]),
				);
				await owner.unsafe(
					`INSERT INTO notes (body${tenancy === 'rls' ? ', tenant_id' : ''}) VALUES ($1${tenancy === 'rls' ? ', 1' : ''}), ($2${tenancy === 'rls' ? ', 2' : ''})`,
					['private tenant one', 'private tenant two'],
				);
				await owner.unsafe(
					`GRANT CONNECT ON DATABASE ${name} TO ${role}; REVOKE TEMPORARY ON DATABASE ${name} FROM PUBLIC; GRANT USAGE ON SCHEMA public TO ${role}; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${role}; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`,
				);
				// Fault injection: accidental admin provisioning must fail BEFORE it could alter shared roles.
				const helper = join(app, 'src/bootstrap/ensureDatabase.ts');

				await Bun.write(
					helper,
					(await readFile(helper, 'utf8')).replace(
						'"@getstrata/core/tenant/enableTenantRls"',
						'"./denyProvisioning.ts"',
					),
				);
				await Bun.write(
					join(app, 'src/bootstrap/denyProvisioning.ts'),
					'export const POSTGRES_APP_ROLE_PASSWORD="dev-strata-app-change-me"; export async function ensurePostgresDatabaseAndAppRole(){throw new Error("Unexpected runtime provisioning");}',
				);
				await Bun.write(
					join(app, 'probe.ts'),
					`import {strict as assert} from "node:assert";
import {bootstrapApp} from "./src/bootstrap/createApp.ts";
import {STARTER_AUTH_SERVICES} from "./src/bootstrap/auth.ts";
assert.equal(process.env.PRODUCTION_ENV_FILE_SENTINEL,undefined,"Production proof must not load development env files");
if(process.env.FRONTEND_MODE==="api" && !process.env.PROBE_AUTH.includes("cookie")){
 assert.equal(process.env.SESSION_SECRET,undefined,"API-only boot must not require a cookie key");
 assert.equal(process.env.OAUTH_STATE_SECRET,undefined,"API-only boot must not borrow a browser-state key");
 assert.ok(process.env.CSRF_SECRET,"Cookieless unsafe requests retain their explicit CSRF key");
}else{
 assert.ok(process.env.SESSION_SECRET,"React flash and cookie authentication require a key");
 assert.equal(process.env.CSRF_SECRET,undefined,"CSRF uses a purpose key derived from SESSION_SECRET");
}
assert.equal(process.env.MIGRATION_DATABASE_URL,undefined,"No admin credential defaults");
assert.equal(process.env.STRATA_APP_PASSWORD,undefined);
if(process.env.TENANCY_DRIVER==="none")assert.equal(process.env.OPERATIONS_DATABASE_URL,undefined);
const app=await bootstrapApp({mode:"http",server:{port:0,native:{hostname:"127.0.0.1"}}}); const server=app.server; assert.ok(server); assert.equal(app.operations,undefined);
const query=(text)=>app.invoke({kind:"command",actor:{kind:"system",policy:"fixture.restricted-runtime-observation"}},({database})=>database.execute({text,params:[]}));
try {
 const authServices=app.context.container.resolve(STARTER_AUTH_SERVICES);
 assert.equal("flash" in authServices,process.env.FRONTEND_MODE==="react");
 assert.ok(authServices.csrf.secret);
 assert.equal(authServices.config.registrationEnabled,false);
 assert.equal(authServices.config.samlEnabled,false);
 assert.equal(authServices.config.oauthEnabled,false);
 assert.equal(authServices.config.scimEnabled,false);
 const response=await fetch("http://127.0.0.1:"+server.port+"/ready"); assert.equal(response.status,200);
 const health=await fetch("http://127.0.0.1:"+server.port+"/health",{headers:{host:"untrusted.invalid","x-tenant-id":"9999"}});
 assert.equal(health.status,process.env.PROBE_SCHEMA_DENIED==="true"?503:200);
 assert.equal(await health.text(),process.env.PROBE_SCHEMA_DENIED==="true"?"degraded":"ok");
 assert.equal(health.headers.get("cache-control"),"no-store");
 const head=await fetch("http://127.0.0.1:"+server.port+"/health",{method:"HEAD"}); assert.equal(head.status,health.status); assert.equal(await head.text(),"");
 const post=await fetch("http://127.0.0.1:"+server.port+"/health",{method:"POST"}); assert.equal(post.status,405); assert.match(post.headers.get('allow')??'',/\\bGET\\b/);
 if (process.env.PROBE_SCHEMA_DENIED!=="true") { const [visible]=await query("SELECT count(*)::int AS count FROM notes"); assert.equal(visible.count,process.env.TENANCY_DRIVER==="rls"?0:2); }
 for (const path of ${JSON.stringify(protectedPaths)}) {
  const response=await fetch("http://127.0.0.1:"+server.port+path);
  assert.ok([401,403].includes(response.status),path+" returned "+response.status+" for an anonymous request");
 }
 const [role]=await query("SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user"); assert.equal(role.rolsuper,false); assert.equal(role.rolbypassrls,false);
} finally {
 const stopped=await app.application.stop({reason:"fixture complete"}); assert.equal(stopped.successful,true); assert.equal(app.application.state.phase,"stopped");
}`,
				);
				url.username = role;
				url.password = password;
				for (const mode of ['production', 'staging']) {
					const env: Record<string, string | undefined> = {
						PATH: process.env.PATH,
						PROBE_AUTH: auth,
						...(session
							? { SESSION_SECRET: randomBytes(48).toString('base64') }
							: { CSRF_SECRET: randomBytes(48).toString('base64') }),
						...(auth !== 'headers' && !cookie
							? { SIGNED_URL_SECRET: randomBytes(48).toString('base64') }
							: {}),
						...(jwt ? { JWT_SECRET: randomBytes(48).toString('base64') } : {}),
						...(token ? { API_TOKEN_DEFAULT_EXPIRY_DAYS: '30' } : {}),
						TOKEN_HASH_PEPPER: randomBytes(48).toString('base64'),
						FRONTEND_MODE: frontend,
						APP_ENV: mode,
						NODE_ENV: mode,
						DATABASE_URL: url.href,
						...(operations ? { OPERATIONS_DATABASE_URL: operations.url } : {}),
						APP_URL: 'https://runtime.example.test',
						AUTH_DEV_HEADERS: 'false',
						TENANT_DEV_HEADERS: 'false',
						TENANCY_DRIVER: tenancy,
						CACHE_DRIVER: 'array',
						QUEUE_DRIVER: 'sync',
						MAIL_DRIVER: 'log',
						// The probe app sends no mail; production refuses the log driver without this.
						MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
						// Only the documented variables: no FEATURE_* flags. The generated config
						// and the framework defaults decide what is enforced.
						...(standard
							? { KMS_ENCRYPTION_KEYRING: encryptionKeyring(randomBytes(32).toString('hex')) }
							: {}),
					};

					for (const key of ['APP_DATABASE_URL', 'MIGRATION_DATABASE_URL', 'STRATA_APP_PASSWORD']) {
						delete env[key];
					}

					if (mode === 'staging') {
						env.APP_DATABASE_URL = url.href;
						const missing = new URL(url.href);

						missing.pathname = `/missing_${id}`;
						env.DATABASE_URL = missing.href;
					}

					for (const denied of [false, true]) {
						if (denied) {
							await owner.unsafe(`REVOKE SELECT ON framework_migrations FROM ${role}`);
						}

						env.PROBE_SCHEMA_DENIED = String(denied);
						const child = Bun.spawn([process.execPath, '--no-env-file', join(app, 'probe.ts')], {
							cwd: app,
							env,
							stdout: 'pipe',
							timeout: 10000,
							killSignal: 'SIGKILL',
							stderr: 'pipe',
						});

						const [exit, stderr] = await Promise.all([
							child.exited,
							new Response(child.stderr).text(),
						]);

						// The probe uses an array cache, sync queue and default local storage.
						expect({
							exit,
							stderr: stderr
								.split('\n')
								.filter(Boolean)
								.map((line) => line.split(':', 1)[0]),
						}).toEqual({
							exit: 0,
							stderr: [
								'[production] CACHE_DRIVER is array',
								'[production] QUEUE_DRIVER is sync',
								'[production] STORAGE_DRIVER is local',
							],
						});

						if (denied) {
							await owner.unsafe(`GRANT SELECT ON framework_migrations TO ${role}`);
						}
					}

					if (standard) {
						// MFA is on, so the boot guard refuses a deployment that left out the keyring.
						const { KMS_ENCRYPTION_KEYRING: _keyring, ...withoutKeyring } = env;

						const refused = Bun.spawn([process.execPath, '--no-env-file', join(app, 'probe.ts')], {
							cwd: app,
							env: withoutKeyring,
							stdout: 'pipe',
							timeout: 10000,
							killSignal: 'SIGKILL',
							stderr: 'pipe',
						});

						const [exit, stderr] = await Promise.all([
							refused.exited,
							new Response(refused.stderr).text(),
						]);

						expect(exit).not.toBe(0);
						expect(stderr).toContain(
							'Set KMS_ENCRYPTION_KEYRING when field encryption or MFA is enabled.',
						);
					}

					const runtime = new SQL(postgresUrlOptions(url.href));

					try {
						expect((await runtime.unsafe('SELECT 1 AS ok'))[0].ok).toBe(1);
					} finally {
						await runtime.close();
					}
				}

				expect((await owner.unsafe('SELECT count(*)::int AS count FROM notes'))[0].count).toBe(2);
			} finally {
				await owner?.close();

				if (created) {
					await control.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
				}

				if (roleCreated) {
					await control.unsafe(`DROP ROLE ${role}`);
				}

				await operations?.drop();
				await control.close();
				await rm(dir, { recursive: true, force: true });
			}
		},
		30000,
	);
}
