import { expect, test } from 'bun:test';

import { createApplicationCachedJson } from '../../src/bootstrap/cachedJson';
import { createCacheProvider } from '../../src/bootstrap/providers/cacheProvider';
import { createConfigProvider } from '../../src/bootstrap/providers/config';
import { configured } from '../helpers/coreProviderConfiguration';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

test('core settings and response policy are captured before application startup', async () => {
	const env = {
		DATABASE_URL: UNOPENED_POSTGRES.url,
		CACHE_DRIVER: 'array',
		APP_NAME: 'Owned',
		APP_URL: 'https://owned.example.test',
		AUTH_DEV_HEADERS: 'true',
		FEATURE_ETAG: 'false',
		QUEUE_MAX_ATTEMPTS: '5',
	};

	const owner = configured(env);

	env.APP_NAME = 'Changed';
	env.APP_URL = 'https://changed.invalid';
	env.AUTH_DEV_HEADERS = 'false';
	env.FEATURE_ETAG = 'true';
	env.QUEUE_MAX_ATTEMPTS = '7';
	try {
		await owner.app.start();
		expect(owner.config.get('app.name')).toBe('Owned');
		expect(owner.config.get('app.url')).toBe('https://owned.example.test');
		expect(owner.config.get('auth.allowDevHeaders')).toBe(true);
		expect(owner.config.get('queue.maxAttempts')).toBe(5);
		const cache = owner.context.dependencies.cache;

		if (!cache) {
			throw new Error('Missing cache capability');
		}

		const response = await createApplicationCachedJson({
			cache,
			container: owner.context.container,
		})('fixture', async () => ({ value: 1 }), [], new Request('https://fixture.test/'));

		expect(response.headers.get('etag')).toBeNull();
		expect(await cache.get('fixture')).toEqual({ value: 1 });
	} finally {
		expect((await owner.app.stop()).successful).toBe(true);
	}
});

test('core config and cache declarations reject invalid settings synchronously', () => {
	expect(() => createConfigProvider({})).toThrow('DATABASE_URL: expected a value (required)');
	// A blank APP_URL means unset, as everywhere else.
	expect(() =>
		createConfigProvider({ DATABASE_URL: 'postgres://u:p@h/db', APP_URL: ' ' }),
	).not.toThrow();
	// The application must supply a complete PostgreSQL URL.
	expect(() => createConfigProvider({ DATABASE_URL: 'malformed' })).toThrow(
		'DATABASE_URL is not a database URL. Expected a postgres:// or postgresql:// URL.',
	);
	expect(() =>
		createConfigProvider({
			DATABASE_URL: UNOPENED_POSTGRES.url,
			APP_DATABASE_URL: 'redis://user:secret@host/0',
		}),
	).toThrow(/^APP_DATABASE_URL starts with "redis:"\. Expected/);
	expect(() => createConfigProvider({ DATABASE_URL: 'mysql://user:secret@host/db' })).toThrow(
		'DATABASE_URL starts with "mysql:". Expected a postgres:// or postgresql:// URL.',
	);
	for (const url of ['sqlite:', 'sqlite::memory:']) {
		expect(() => createConfigProvider({ DATABASE_URL: url })).toThrow(
			'DATABASE_URL is not a database URL. Expected a postgres:// or postgresql:// URL.',
		);
	}

	for (const [url, scheme] of [
		['postgres:', 'postgres'],
		['postgres://', 'postgres'],
		['postgres:local', 'postgres'],
		['postgresql://user:secret@ host', 'postgresql'],
	] as const) {
		expect(() => createConfigProvider({ DATABASE_URL: url })).toThrow(
			`DATABASE_URL is an incomplete ${scheme}: URL.`,
		);
	}

	for (const url of ['postgres://h/db', 'postgres:///db', 'POSTGRESQL://h/db']) {
		expect(() => createConfigProvider({ DATABASE_URL: url })).not.toThrow();
	}

	expect(() =>
		createConfigProvider({
			DATABASE_URL: UNOPENED_POSTGRES.url,
			QUEUE_BACKOFF_MS: '-1',
			AUTH_DEV_HEADERS: '1',
		}),
	).toThrow(
		[
			'Invalid environment:',
			'  AUTH_DEV_HEADERS="1": expected true or false',
			'  QUEUE_BACKOFF_MS="-1": expected an integer between 0 and 2147483647',
		].join('\n'),
	);
	expect(() => createCacheProvider({ CACHE_DRIVER: 'unknown' })).toThrow(
		'CACHE_DRIVER="unknown": expected one of array, redis',
	);
	expect(() => createCacheProvider({ CACHE_DRIVER: 'unknown', TENANCY_DRIVER: 'invalid' })).toThrow(
		/TENANCY_DRIVER/,
	);
});

test('HTTP, upload and token policies belong to the configuration declaration before startup', async () => {
	const env = {
		DATABASE_URL: UNOPENED_POSTGRES.url,
		CACHE_DRIVER: 'array',
		APP_URL: 'https://a.test/',
		FRONTEND_MODE: 'react',
		FEATURE_PUBLIC_READS: 'true',
		FEATURE_EMAIL_VERIFICATION: 'true',
		MAX_UPLOAD_BYTES: '4',
		UPLOAD_ALLOW_UNKNOWN_MIME: 'true',
		API_TOKEN_DEFAULT_EXPIRY_DAYS: '30',
		RATE_LIMIT_PER_MINUTE: '2',
		APP_KEY_PREFIX: 'owner-a',
		TRUSTED_PROXIES: '10.0.0.1',
	};

	const owner = configured(env);

	Object.assign(env, {
		APP_URL: 'https://other.test',
		FRONTEND_MODE: 'api',
		FEATURE_PUBLIC_READS: 'false',
		FEATURE_EMAIL_VERIFICATION: 'false',
		MAX_UPLOAD_BYTES: '999',
		UPLOAD_ALLOW_UNKNOWN_MIME: 'false',
		API_TOKEN_DEFAULT_EXPIRY_DAYS: '999',
		RATE_LIMIT_PER_MINUTE: '999',
		APP_KEY_PREFIX: 'other',
		TRUSTED_PROXIES: '10.0.0.2',
	});
	try {
		await owner.app.start();
		expect(owner.config.get('http.features')).toEqual({
			emailVerificationRequired: true,
			viewsEnabled: true,
			publicReadsEnabled: true,
			etagEnabled: true,
		});
		expect(owner.config.get('http.uploadPolicy')).toEqual({ maxBytes: 4, allowUnknownMime: true });
		expect(owner.config.get('auth.defaultTokenExpiryDays')).toBe(30);
		expect(owner.config.get('http.responsePolicy')).toMatchObject({
			cors: { allowedOrigins: ['https://a.test'] },
			rateLimitPerMinute: 2,
			namespace: 'owner-a',
			proxyTrust: { proxies: ['10.0.0.1'], hops: 0 },
		});
	} finally {
		expect((await owner.app.stop()).successful).toBe(true);
	}
});

test('app.env reports the env the production rule used, never an implied local', async () => {
	for (const [env, expected] of [
		[{ NODE_ENV: 'production' }, 'production'],
		[{ NODE_ENV: 'development' }, 'development'],
		[{ APP_ENV: ' staging ', NODE_ENV: 'production' }, 'staging'],
	] as const) {
		const owner = configured({
			DATABASE_URL: UNOPENED_POSTGRES.url,
			CACHE_DRIVER: 'array',
			...env,
		});

		try {
			await owner.app.start();
			expect(owner.config.get('app.env')).toBe(expected);
		} finally {
			await owner.app.stop();
		}
	}
});
