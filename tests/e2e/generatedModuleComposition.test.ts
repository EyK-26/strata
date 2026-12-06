import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createGeneratedSecurityApp } from '../helpers/generatedSecurityApp';

test('installed generated modules enforce create policy and use their boot API prefix', async () => {
	const fixture = await createGeneratedSecurityApp('sqlite', [
		'--frontend=server-htmx',
		'--auth=cookie-token',
		'--tenancy=none',
		'--cache=array',
		'--queue=sync',
		'--mail=log',
		'--no-docker',
		'--no-scim',
		'--no-mfa',
		'--no-email-verification',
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
		TOKEN_HASH_PEPPER: pepper,
		SESSION_SECRET: 'generated-module-session-secret-for-this-fixture',
		SIGNED_URL_SECRET: 'generated-module-signed-secret-for-this-fixture',
		AUTH_DEV_HEADERS: 'false',
		OTEL_SDK_DISABLED: 'true',
	};

	const cli = 'node_modules/@getstrata/cli/cli.ts';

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
		const policyPath = join(fixture.app, 'src/modules/article/policies/ArticlePolicy.ts');

		const policy = await readFile(policyPath, 'utf8');

		const allow = 'override create(_user: AuthUser | null): boolean {\n    return true;';

		expect(policy).toContain(allow);
		const tokens: string[] = [];

		const allowedIds: number[] = [];

		{
			using database = new Database(fixture.runtimeUrl.slice('sqlite:'.length));

			database.exec('CREATE TABLE article (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
			database.exec('CREATE TABLE badge (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
			database.exec('CREATE TABLE article_writes (name TEXT NOT NULL)');
			database.exec(
				'CREATE TRIGGER log_article AFTER INSERT ON article BEGIN INSERT INTO article_writes VALUES (NEW.name); END',
			);

			for (const [name, permissions] of [
				['Denied', ['articles:create']],
				['Allowed', ['articles:create', 'articles:update', 'articles:delete']],
				['Allowed', []],
			] as const) {
				const token = crypto.randomUUID();

				const row = database
					.query<{ id: number }, [string, string]>(
						"INSERT INTO users (name, email, password) VALUES (?, ?, 'unused-password') RETURNING id",
					)
					.get(name, `${token}@example.test`);

				ok(row);
				database.run(
					'INSERT INTO api_tokens (user_id, name, token_hash, abilities) VALUES (?, ?, ?, ?)',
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
		}

		await writeFile(
			policyPath,
			policy.replace(
				allow,
				allow.replace('true;', `${JSON.stringify(allowedIds)}.includes(Number(_user?.id));`),
			),
		);
		await writeFile(
			join(fixture.app, 'src/generatedModuleProbe.ts'),
			await readFile(new URL('../fixtures/generated-module.ts.template', import.meta.url), 'utf8'),
		);
		await run('src/generatedModuleProbe.ts', ...tokens);
		using database = new Database(fixture.runtimeUrl.slice('sqlite:'.length));

		expect(database.query('SELECT name FROM article').all()).toEqual([]);
		expect(database.query('SELECT name FROM article_writes').all()).toEqual([
			{ name: 'Allowed article' },
		]);
	} finally {
		await fixture.close();
	}
}, 90000);
