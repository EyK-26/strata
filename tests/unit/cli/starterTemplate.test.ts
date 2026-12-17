import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import { renderPackageJson } from '../../../packages/strata-starter/src/renderProjectMetadata';
import { createApplicationConfigProvider } from '../../../src/bootstrap/application/services';
import { CSRF_TARGET_ORIGIN_CONFIG_KEY } from '../../../src/bootstrap/config';
import { ConfigStore, ServiceContainer } from '../../../src/core/contracts/container';
import type { ServiceProvider } from '../../../src/core/contracts/di';

describe('starter template CLI', () => {
	test('depends on @getstrata/cli and uses strata scripts', async () => {
		const packageJson = JSON.parse(renderPackageJson('template-contract')) as {
			scripts: Record<string, string>;
			dependencies: Record<string, string>;
		};

		expect(packageJson.dependencies['@getstrata/cli']).toBe('^7.0.0');
		expect(packageJson.dependencies['@getstrata/core']).toBe('^7.0.0');
		expect(packageJson.dependencies['@getstrata/bootstrap']).toBe('^7.0.0');
		expect(packageJson.dependencies.eta).toBeUndefined();
		expect(packageJson.scripts.dev).toBe('strata dev');
		expect(packageJson.scripts.start).toBe('strata start');
		expect(packageJson.scripts['db:migrate']).toBe('strata migrate');
		expect(packageJson.scripts['db:fresh']).toBe('strata migrate:fresh');
		expect(packageJson.scripts['queue:work']).toBe('strata queue:work');
	});

	test('create-strata next steps use bun run scripts, not a global strata', async () => {
		const source = await readFile(
			join(process.cwd(), 'packages/strata-starter/src/generate.ts'),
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
	const { renderEnvExample } = await import('../../../packages/strata-starter/src/renderEnv.ts');

	const { layersFromFlags, parseCreateStrataArgs } =
		await import('../../../packages/strata-starter/src/parseArgs.ts');

	const env = renderEnvExample(
		'cors-app',
		compileStarterFeatures(layersFromFlags(parseCreateStrataArgs(['cors-app']))),
	);

	const docs = await readFile(join(import.meta.dir, '../../../docs/PRODUCTION.md'), 'utf8');

	expect(docs).toContain('CORS_ALLOWED_ORIGINS');
	expect(docs).toContain('production rejects `*`');
	expect(docs).toContain('CORS_ADDITIONAL_ALLOWED_HEADERS');
	const { resolveHttpResponsePolicy } = await import('../../../src/bootstrap/providers/config');

	const { createCorsMiddleware, resolveCorsConfig } =
		await import('@getstrata/core/http/corsMiddleware');

	const defaults = resolveHttpResponsePolicy({
		APP_ENV: 'production',
		APP_URL: 'https://owner.test',
	});

	expect(defaults.cors?.allowedOrigins).toEqual(['https://owner.test']);
	expect(defaults.cors?.additionalAllowedHeaders).toEqual([]);
	const denied = await createCorsMiddleware(defaults.cors)(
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
	const { assertProductionSecrets } = await import('@getstrata/bootstrap/secretsGuard');

	expect(() =>
		assertProductionSecrets({
			APP_ENV: 'production',
			FRONTEND_MODE: 'api',
			APP_URL: 'https://owner.test',
			AUTH_DEV_HEADERS: 'false',
			MAIL_DRIVER: 'smtp',
			TOKEN_HASH_PEPPER: 'cors-fixture-token-pepper-of-sufficient-length',
			FEATURE_MFA: 'false',
			CORS_ALLOWED_ORIGINS: '*',
		}),
	).toThrow(/CORS_ALLOWED_ORIGINS/);
	expect(env.split('\n').some((line) => line.startsWith('CORS_ADDITIONAL_ALLOWED_HEADERS='))).toBe(
		false,
	);
	expect(env.split('\n').some((line) => line.startsWith('CORS_ALLOWED_ORIGINS='))).toBe(false);
});

test('CSRF deployment guidance and env example describe the optional public target', async () => {
	const { renderEnvExample } = await import('../../../packages/strata-starter/src/renderEnv.ts');

	const { layersFromFlags, parseCreateStrataArgs } =
		await import('../../../packages/strata-starter/src/parseArgs.ts');

	const layers = layersFromFlags(parseCreateStrataArgs(['csrf-app']));

	const env = renderEnvExample('csrf-app', compileStarterFeatures(layers));

	const docs = await readFile(join(import.meta.dir, '../../../docs/PRODUCTION.md'), 'utf8');

	expect(docs).toContain('CSRF_TARGET_ORIGIN=https://app.example.com');
	expect(docs).toContain('Empty or invalid explicit values refuse kernel construction.');
	expect(env).toContain('# CSRF_TARGET_ORIGIN=');
	expect(env).toContain('# Production accepts form origins from APP_URL behind TLS offload.');
	expect(docs).toContain('in production, the origin of `APP_URL`');
	expect(env.split('\n').some((line) => line.startsWith('CSRF_TARGET_ORIGIN='))).toBe(false);
	const values = await registerConfig(
		createApplicationConfigProvider(appConfig, { CSRF_TARGET_ORIGIN: 'https://app.example.com' }),
	);

	expect(values.get(CSRF_TARGET_ORIGIN_CONFIG_KEY)).toBe('https://app.example.com');
	const unset = await registerConfig(createApplicationConfigProvider(appConfig, {}));

	expect(unset.has(CSRF_TARGET_ORIGIN_CONFIG_KEY)).toBe(false);
	const { createCsrfMiddleware } = await import('@getstrata/core/http/csrfMiddleware');

	expect(() =>
		createCsrfMiddleware({
			token: {
				secret: 'csrf-fixture-secret-of-sufficient-length',
				cookieName: 'fixture_csrf',
				production: true,
			},
			targetOrigin: 'https://app.example.com/non-root-path',
		}),
	).toThrow(/CSRF targetOrigin/);
});

const appConfig = {
	appUrl: 'https://owner.test',
	databaseUrl: 'postgres://strata@127.0.0.1:1/unopened_test',
	port: 3000,
	shutdownTimeoutMs: 30000,
	logLevel: 'info' as const,
};

async function registerConfig(provider: ServiceProvider): Promise<ConfigStore> {
	const config = new ConfigStore(),
		container = new ServiceContainer();

	const invoke = async () => {
		throw new Error('Config registration must not invoke persistence.');
	};

	await provider.register?.({
		config,
		container,
		invoke,
		dependencies: { container, invoke },
		onCleanup: () => {},
	});

	return config;
}

test("config providers capture each owner's debug setting before registration", async () => {
	const firstEnv = { APP_DEBUG: 'true' },
		secondEnv = { APP_DEBUG: 'false' };

	const first = createApplicationConfigProvider(appConfig, firstEnv),
		second = createApplicationConfigProvider(appConfig, secondEnv);

	firstEnv.APP_DEBUG = 'false';
	secondEnv.APP_DEBUG = 'true';
	expect((await registerConfig(first)).get('app.debug')).toBe(true);
	expect((await registerConfig(second)).get('app.debug')).toBe(false);
});
