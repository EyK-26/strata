import { afterEach, describe, expect, test } from 'bun:test';

import * as contentSecurityPolicy from '../../src/config/contentSecurityPolicy';
import { corsConfig, resolveCorsConfig } from '../../src/config/cors';
import * as uploads from '../../src/config/uploads';
import * as coreContentSecurityPolicy from '../../src/core/http/contentSecurityPolicy';
import { resolveCorsConfig as coreResolveCorsConfig } from '../../src/core/http/corsMiddleware';
import * as coreUploads from '../../src/core/http/uploads';
import { restoreEnvVar } from '../helpers/restoreEnv';

type AppConfigModule = typeof import('../../src/config/app');

type AuthConfigModule = typeof import('../../src/config/auth');

const APP_KEYS = ['APP_NAME', 'APP_ENV', 'APP_DEBUG', 'APP_URL', 'API_PREFIX'] as const;

const previous = Object.fromEntries(
	[...APP_KEYS, 'AUTH_DEV_HEADERS'].map((key) => [key, process.env[key]]),
);

let evaluation = 0;

/** These modules snapshot the environment when evaluated; load a fresh instance per case. */
function freshImport<T>(path: string): Promise<T> {
	evaluation++;

	return import(`${path}?env-case=${evaluation}`) as Promise<T>;
}

afterEach(() => {
	for (const [key, value] of Object.entries(previous)) {
		restoreEnvVar(key, value);
	}
});

describe('src/config/app', () => {
	test('reads application settings from the environment', async () => {
		Object.assign(process.env, {
			APP_NAME: '  Acme Portal  ',
			APP_ENV: 'staging',
			APP_DEBUG: 'true',
			APP_URL: 'https://acme.example',
			API_PREFIX: '/api/v2',
		});

		const { appConfig } = await freshImport<AppConfigModule>('../../src/config/app.ts');

		expect(appConfig).toEqual({
			name: 'Acme Portal',
			env: 'staging',
			debug: true,
			url: 'https://acme.example',
			apiPrefix: '/api/v2',
		});
	});

	test('falls back to defaults when unset or blank; env follows NODE_ENV', async () => {
		for (const key of APP_KEYS) {
			delete process.env[key];
		}

		process.env.APP_NAME = '   ';
		process.env.APP_DEBUG = '1';

		const { appConfig } = await freshImport<AppConfigModule>('../../src/config/app.ts');

		expect(appConfig).toEqual({
			name: 'Strata',
			// Without APP_ENV the reported env is the one the production rule used: bun test runs
			// with NODE_ENV=test. It never claims `local` for a process that may be production.
			env: 'test',
			debug: false,
			url: 'http://localhost:3000',
			apiPrefix: '/api/v1',
		});
	});
});

describe('src/config/auth', () => {
	test('enables development auth headers only for AUTH_DEV_HEADERS=true', async () => {
		process.env.AUTH_DEV_HEADERS = 'true';
		const enabled = await freshImport<AuthConfigModule>('../../src/config/auth.ts');

		process.env.AUTH_DEV_HEADERS = '1';
		const disabled = await freshImport<AuthConfigModule>('../../src/config/auth.ts');

		expect(enabled.authConfig).toEqual({ allowDevHeaders: true, tokenDefaultAbilities: [] });
		expect(disabled.authConfig).toEqual({ allowDevHeaders: false, tokenDefaultAbilities: [] });
	});
});

describe('src/config/cors', () => {
	test('exposes the default CORS policy through live getters', () => {
		const defaults = coreResolveCorsConfig();

		expect(resolveCorsConfig).toBe(coreResolveCorsConfig);
		expect(corsConfig.allowedOrigins).toEqual([]);
		expect(corsConfig.allowedMethods).toEqual(defaults.allowedMethods);
		expect(corsConfig.allowedHeaders).toEqual(defaults.allowedHeaders);
		expect(corsConfig.allowedHeaders).toContain('X-CSRF-Token');
		expect(corsConfig.maxAgeSeconds).toBe(86_400);
		expect(corsConfig.allowedMethods).not.toBe(corsConfig.allowedMethods);
	});
});

describe('src/config re-export modules', () => {
	test('content security policy helpers are the core implementations', () => {
		expect(contentSecurityPolicy.generateCspNonce).toBe(coreContentSecurityPolicy.generateCspNonce);
		expect(contentSecurityPolicy.HTMX_2_0_4_INDICATOR_STYLE_HASH).toBe(
			coreContentSecurityPolicy.HTMX_2_0_4_INDICATOR_STYLE_HASH,
		);
		expect(contentSecurityPolicy.resolveContentSecurityPolicy).toBe(
			coreContentSecurityPolicy.resolveContentSecurityPolicy,
		);
		expect(contentSecurityPolicy.resolveHtmlContentSecurityPolicy).toBe(
			coreContentSecurityPolicy.resolveHtmlContentSecurityPolicy,
		);
		expect(contentSecurityPolicy.serverHtmxContentSecurityPolicy).toBe(
			coreContentSecurityPolicy.serverHtmxContentSecurityPolicy,
		);
		expect(contentSecurityPolicy.spaContentSecurityPolicy).toBe(
			coreContentSecurityPolicy.spaContentSecurityPolicy,
		);
		expect(contentSecurityPolicy.strictApiContentSecurityPolicy).toBe(
			coreContentSecurityPolicy.strictApiContentSecurityPolicy,
		);
	});

	test('upload limits and MIME checks are the core implementations', () => {
		expect(uploads.ALLOWED_UPLOAD_MIME_TYPES).toBe(coreUploads.ALLOWED_UPLOAD_MIME_TYPES);
		expect(uploads.DEFAULT_MAX_UPLOAD_BYTES).toBe(coreUploads.DEFAULT_MAX_UPLOAD_BYTES);
		expect(uploads.isAllowedMimeType).toBe(coreUploads.isAllowedMimeType);
		expect(uploads.resolveMaxUploadBytes).toBe(coreUploads.resolveMaxUploadBytes);
	});
});
