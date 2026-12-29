import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { decide } from '../../../packages/create-strata/src/decisions.ts';
import { parseFlags } from '../../../packages/create-strata/src/flags.ts';
import { renderPackageJson } from '../../../packages/create-strata/src/renderProjectMetadata';
import { createApplicationSettings } from '../../../src/bootstrap/application/services';

describe('starter template CLI', () => {
	test('depends on the framework alone and uses strata scripts', async () => {
		const packageJson = JSON.parse(
			renderPackageJson('template-contract', decide({ frontend: 'api' })),
		) as {
			scripts: Record<string, string>;
			dependencies: Record<string, string>;
		};

		expect(
			Object.entries(packageJson.dependencies).filter(([name]) => name.startsWith('@getstrata/')),
		).toEqual([['@getstrata/framework', '17.0.0']]);
		expect(packageJson.scripts.dev).toBe('strata dev');
		expect(packageJson.scripts.start).toBe('strata start');
		expect(packageJson.scripts['db:migrate']).toBe('strata migrate');
		expect(packageJson.scripts['db:fresh']).toBe('strata migrate:fresh');
		expect(packageJson.scripts['queue:work']).toBeUndefined();
	});

	test('create-strata next steps use bun run scripts, not a global strata', async () => {
		const source = await readFile(
			join(process.cwd(), 'packages/create-strata/src/generate.ts'),
			'utf8',
		);

		// `strata` lands in the app's node_modules/.bin, not on PATH, so the
		// printed steps have to go through the package.json scripts.
		expect(source).toContain('bun run db:migrate');
		expect(source).toContain('bun run dev');
		expect(source).not.toContain('console.log("  strata migrate")');
		expect(source).not.toContain('console.log("  strata dev\\n")');
	});
});

test('CORS guidance stays outside slim env and preserves explicit safe policy', async () => {
	const { renderEnvExample } =
		await import('../../../packages/create-strata/src/renderEnvironment.ts');

	const env = renderEnvExample('cors-app', decide(parseFlags(['cors-app'])));

	const docs = await readFile(join(import.meta.dir, '../../../docs/deployment.md'), 'utf8');

	expect(docs).toContain('CORS_ALLOWED_ORIGINS');
	expect(docs).toContain('Production refuses `*`');
	expect(docs).toContain('CORS_ADDITIONAL_ALLOWED_HEADERS');
	const { resolveHttpResponsePolicy } = await import('../../../src/bootstrap/httpResponsePolicy');

	const { resolveCorsConfig } = await import('#core/http/corsMiddleware');

	const { corsAnswers } = await import('../../helpers/cors');

	const defaults = resolveHttpResponsePolicy({
		APP_ENV: 'production',
		APP_URL: 'https://owner.test',
	});

	expect(defaults.cors?.allowedOrigins).toEqual(['https://owner.test']);
	expect(defaults.cors?.additionalAllowedHeaders).toEqual([]);
	const denied = await corsAnswers(defaults.cors)(
		new Request('https://owner.test/resource', { headers: { origin: 'https://other.test' } }),
		async () => new Response('ok'),
	);

	expect(denied.headers.get('access-control-allow-origin')).toBeNull();
	const configured = resolveHttpResponsePolicy({
		APP_ENV: 'production',
		APP_URL: 'https://owner.test',
		CORS_ALLOWED_ORIGINS: 'https://app.example.com',
		CORS_ADDITIONAL_ALLOWED_HEADERS: 'Idempotency-Key,X-Correlation-Id',
	});

	expect(resolveCorsConfig(configured.cors).allowedOrigins).toEqual(['https://app.example.com']);
	expect(resolveCorsConfig(configured.cors).allowedHeaders).toContain('X-CSRF-Token');
	expect(resolveCorsConfig(configured.cors).allowedHeaders).toContain('Idempotency-Key');
	expect(resolveCorsConfig(configured.cors).allowedHeaders).toContain('X-Correlation-Id');
	expect(() => resolveHttpResponsePolicy({ CORS_ADDITIONAL_ALLOWED_HEADERS: '*' })).toThrow(
		'CORS additional headers must be explicit valid HTTP header names',
	);
	const { assertProductionSecrets } = await import('#bootstrap/secretsGuard');

	expect(() =>
		assertProductionSecrets(
			{
				APP_ENV: 'production',
				FRONTEND_MODE: 'api',
				APP_URL: 'https://owner.test',
				AUTH_DEV_HEADERS: 'false',
				MAIL_DRIVER: 'smtp',
				TOKEN_HASH_PEPPER: 'cors-fixture-token-pepper-of-sufficient-length',
				CORS_ALLOWED_ORIGINS: '*',
			},
			{ workspaces: false, accounts: {} },
		),
	).toThrow(/CORS_ALLOWED_ORIGINS/);
	expect(env.split('\n').some((line) => line.startsWith('CORS_ADDITIONAL_ALLOWED_HEADERS='))).toBe(
		false,
	);
	expect(env.split('\n').some((line) => line.startsWith('CORS_ALLOWED_ORIGINS='))).toBe(false);
});

test('CSRF deployment guidance and env example describe the optional public target', async () => {
	const { renderEnvExample } =
		await import('../../../packages/create-strata/src/renderEnvironment.ts');

	const env = renderEnvExample('csrf-app', decide({}));

	const docs = await readFile(join(import.meta.dir, '../../../docs/deployment.md'), 'utf8');

	expect(docs).toContain('CSRF_TARGET_ORIGIN');
	expect(env).toContain('# CSRF_TARGET_ORIGIN=');
	expect(env).toContain('# Production accepts form origins from APP_URL behind TLS offload.');
	expect(docs).toContain('form posts from it are accepted when TLS ends at the proxy');
	expect(env.split('\n').some((line) => line.startsWith('CSRF_TARGET_ORIGIN='))).toBe(false);
	const values = createApplicationSettings('https://owner.test', {
		CSRF_TARGET_ORIGIN: 'https://app.example.com',
	});

	expect(values.csrfTargetOrigin).toBe('https://app.example.com');
	const unset = createApplicationSettings('https://owner.test', {});

	expect(unset.csrfTargetOrigin).toBeUndefined();
	const { createCsrfCheck } = await import('#core/http/csrfProtection');

	expect(() =>
		createCsrfCheck({
			token: {
				secret: 'csrf-fixture-secret-of-sufficient-length',
				cookieName: 'fixture_csrf',
				production: true,
			},
			targetOrigin: 'https://app.example.com/non-root-path',
		}),
	).toThrow(/CSRF targetOrigin/);
});
