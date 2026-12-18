import { expect, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import {
	allowMemberPolicy,
	configureGeneratedModuleAbilities,
} from '../helpers/generatedModuleAbilities';
import { createGeneratedSecurityApp } from '../helpers/generatedSecurityApp';

test('installed generated modules enforce create policy and use their boot API prefix', async () => {
	const fixture = await createGeneratedSecurityApp('none', [
		'--frontend=react',
		'--auth=cookie-token',
		'--tenancy=none',
		'--cache=array',
		'--queue=sync',
		'--mail=log',
		'--no-docker',
		'--no-scim',
		'--mfa',
		'--email-verification',
		'--no-metrics',
	]);

	const pepper = 'generated-module-test-pepper-for-owned-tokens';

	const env = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		TMPDIR: process.env.TMPDIR,
		APP_ENV: 'test',
		APP_URL: 'http://127.0.0.1:3000',
		DATABASE_URL: fixture.runtimeUrl,
		MIGRATION_DATABASE_URL: fixture.migrationUrl,
		TOKEN_HASH_PEPPER: pepper,
		FEATURE_MFA: 'true',
		FEATURE_EMAIL_VERIFICATION: 'true',
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
		SESSION_SECRET: 'generated-module-session-secret-for-this-fixture',
		SIGNED_URL_SECRET: 'generated-module-signed-secret-for-this-fixture',
		AUTH_DEV_HEADERS: 'false',
		OTEL_SDK_DISABLED: 'true',
	};

	const cli = 'node_modules/@getstrata/cli/cli.ts';

	const admin = new SQL({ ...postgresUrlOptions(fixture.migrationUrl), max: 1 });

	async function run(...args: string[]) {
		const child = Bun.spawn([process.execPath, '--no-env-file', ...args], {
			cwd: fixture.app,
			env,
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 30000,
		});

		const [exit, out, err] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);

		expect(exit, out + err).toBe(0);
	}

	try {
		await configureGeneratedModuleAbilities(fixture.app, [
			'articles:create',
			'articles:list',
			'badges:list',
			'articles:update',
			'articles:delete',
		]);
		await run(cli, 'migrate');
		await run(cli, 'make:module', 'Article');
		await run(cli, 'make:module', 'Badge', '--with-web');
		const registry = join(fixture.app, 'src/models/register.ts');

		const registration = await readFile(registry, 'utf8');

		await writeFile(
			registry,
			'import { Article } from "../modules/article/models/Article.ts";\n' +
				'import { Badge } from "../modules/badge/models/Badge.ts";\n' +
				registration.replace('Object.freeze([', 'Object.freeze([Article, Badge, '),
		);
		await allowMemberPolicy(fixture.app, 'Badge');
		await allowMemberPolicy(fixture.app, 'Article');
		const policyPath = join(fixture.app, 'src/modules/article/policies/ArticlePolicy.ts');

		const policy = await readFile(policyPath, 'utf8');

		const allow =
			'override create(_user: AuthUser | null): boolean {\n    return _user?.role === "member";';

		expect(policy).toContain(allow);
		const tokens: string[] = [];

		const allowedIds: number[] = [];

		// The schema owner prepares tables and accounts; the app runs as the restricted role.
		const runtimeRole = new URL(fixture.runtimeUrl).username;

		await admin.unsafe('CREATE TABLE articles (id SERIAL PRIMARY KEY, name TEXT NOT NULL)');
		await admin.unsafe('CREATE TABLE badges (id SERIAL PRIMARY KEY, name TEXT NOT NULL)');
		await admin.unsafe('CREATE TABLE article_writes (name TEXT NOT NULL)');
		await admin.unsafe(
			'CREATE FUNCTION log_article() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO article_writes VALUES (NEW.name); RETURN NEW; END $$',
		);
		await admin.unsafe(
			'CREATE TRIGGER log_article AFTER INSERT ON articles FOR EACH ROW EXECUTE FUNCTION log_article()',
		);
		await admin.unsafe(
			`GRANT SELECT, INSERT, UPDATE, DELETE ON articles, badges, article_writes TO "${runtimeRole}"`,
		);
		await admin.unsafe(
			`GRANT USAGE, SELECT ON SEQUENCE articles_id_seq, badges_id_seq TO "${runtimeRole}"`,
		);

		for (const [name, permissions, isAdmin] of [
			['Denied', ['articles:create'], false],
			[
				'Allowed',
				['articles:create', 'articles:update', 'articles:delete', 'articles:list', 'badges:list'],
				false,
			],
			['Allowed', [], false],
			['Allowed', ['articles:create', 'articles:update', 'articles:delete'], true],
		] as const) {
			const token = crypto.randomUUID();

			const [row]: Array<{ id: number }> = await admin.unsafe(
				"INSERT INTO users (name, email, email_lookup, password, is_admin, mfa_enabled, email_verified_at) VALUES ($1, $2, $2, 'unused-password', $3, $3, NOW()) RETURNING id",
				[name, `${token}@example.test`, isAdmin],
			);

			ok(row);
			await admin.unsafe(
				"INSERT INTO api_tokens (user_id, name, token_hash, abilities, expires_at) VALUES ($1, $2, $3, $4, NOW() + INTERVAL '1 hour')",
				[
					row.id,
					'module fixture',
					createHmac('sha256', pepper).update(token).digest('hex'),
					JSON.stringify(permissions),
				],
			);
			tokens.push(token);

			if (name === 'Allowed') {
				allowedIds.push(row.id);
			}
		}

		await writeFile(
			policyPath,
			policy.replace(
				allow,
				allow.replace(
					'_user?.role === "member";',
					`${JSON.stringify(allowedIds)}.includes(Number(_user?.id));`,
				),
			),
		);
		await writeFile(
			join(fixture.app, 'src/generatedModuleProbe.ts'),
			await readFile(new URL('../fixtures/generated-module.ts.template', import.meta.url), 'utf8'),
		);
		await run('src/generatedModuleProbe.ts', ...tokens);

		expect([...(await admin.unsafe('SELECT name FROM articles'))]).toEqual([]);
		expect([...(await admin.unsafe('SELECT name FROM article_writes'))]).toEqual([
			{ name: 'Allowed article' },
		]);
	} finally {
		await admin.close();
		await fixture.close();
	}
}, 90000);
