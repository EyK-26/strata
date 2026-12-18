import { describe, expect, test } from 'bun:test';

import {
	apiPrefix,
	appCookieName,
	appDisplayName,
	appEnv,
	appKeyPrefix,
	appUrl,
	appUserAgent,
	namespacedRedisKey,
	otelServiceName,
	requireConfiguredSecret,
	sdkClientClassName,
	siemEventType,
	smtpEhloHost,
	webhookSignatureHeader,
} from '../../src/core/runtime/appKeyPrefix';
import { restoreEnvVar } from '../helpers/restoreEnv';

describe('appKeyPrefix', () => {
	test('defaults to strata', () => {
		const env = { APP_ENV: 'test' };

		expect(appKeyPrefix(env)).toBe('strata');
		expect(appCookieName('session', env)).toBe('strata_session');
		expect(appCookieName('csrf', env)).toBe('strata_csrf');
		expect(smtpEhloHost(env)).toBe('strata.local');
		expect(siemEventType(env)).toBe('strata.audit');
		expect(appUserAgent(env)).toBe('strata');
		expect(otelServiceName(env)).toBe('strata-api');
		expect(webhookSignatureHeader(env)).toBe('x-strata-signature');
		expect(appDisplayName(env)).toBe('Strata');
	});

	test('honors distinct app prefixes and Redis namespaces', () => {
		const previous = process.env.APP_KEY_PREFIX;

		process.env.APP_KEY_PREFIX = 'worker';
		try {
			const env = { APP_ENV: 'test', APP_KEY_PREFIX: 'forum' };

			expect(appKeyPrefix(env)).toBe('forum');
			expect(appCookieName('session', env)).toBe('forum_session');
			expect(appCookieName('mfa_pending', env)).toBe('forum_mfa_pending');
			expect(smtpEhloHost(env)).toBe('forum.local');
			expect(siemEventType(env)).toBe('forum.audit');
			expect(appUserAgent(env)).toBe('forum');
			expect(otelServiceName(env)).toBe('forum-api');
			expect(webhookSignatureHeader(env)).toBe('x-forum-signature');
			expect(namespacedRedisKey('queue:default')).toBe('worker:queue:default');
		} finally {
			restoreEnvVar('APP_KEY_PREFIX', previous);
		}
	});

	test('honors explicit identity overrides and sanitizes EHLO hosts', () => {
		const env = {
			MAIL_EHLO: 'mail.forum.test',
			SIEM_EVENT_TYPE: 'forum.siem',
			APP_USER_AGENT: 'ForumBot/1.0',
			OTEL_SERVICE_NAME: 'forum-web',
			WEBHOOK_SIGNATURE_HEADER: 'x-forum-hook',
			APP_NAME: 'Forum',
		};

		expect(smtpEhloHost(env)).toBe('mail.forum.test');
		expect(smtpEhloHost({ MAIL_EHLO: '!!!' })).toBe('strata.local');
		expect(siemEventType(env)).toBe('forum.siem');
		expect(appUserAgent(env)).toBe('ForumBot/1.0');
		expect(otelServiceName(env)).toBe('forum-web');
		expect(webhookSignatureHeader(env)).toBe('x-forum-hook');
		expect(appDisplayName(env)).toBe('Forum');
	});

	test('resolves app URL, env, API prefix, and SDK class from caller input', () => {
		expect(appEnv({ NODE_ENV: 'test' })).toBe('test');
		expect(appUrl({})).toBe('http://localhost:3000');
		expect(apiPrefix({})).toBe('/api/v1');
		expect(sdkClientClassName({})).toBe('StrataClient');

		const env = {
			APP_ENV: 'production',
			APP_URL: 'https://forum.test/',
			API_PREFIX: 'api/v2/',
			APP_NAME: 'Forum',
		};

		expect(appEnv(env)).toBe('production');
		expect(appUrl(env)).toBe('https://forum.test');
		expect(apiPrefix(env)).toBe('/api/v2');
		expect(sdkClientClassName(env)).toBe('ForumClient');
		expect(sdkClientClassName({ ...env, APP_SDK_CLASS: 'ForumApi' })).toBe('ForumApi');
		expect(sdkClientClassName({ APP_SDK_CLASS: '123Bad', APP_NAME: '!!!' })).toBe('AppClient');
		expect(apiPrefix({ API_PREFIX: '///' })).toBe('/api/v1');
	});

	test('requireConfiguredSecret throws outside development and falls back locally', () => {
		const local = requireConfiguredSecret(['JWT_SECRET'], 'jwt-secret', { APP_ENV: 'local' });

		// Random per process: never derived from the app name, stable within the process.
		expect(local).toMatch(/^[\w-]{43}$/);
		expect(local).not.toContain('jwt');
		expect(requireConfiguredSecret(['JWT_SECRET'], 'jwt-secret', { APP_ENV: 'local' })).toBe(local);
		// Two apps in one process never share a development key.
		expect(
			requireConfiguredSecret(['JWT_SECRET'], 'jwt-secret', {
				APP_ENV: 'local',
				APP_KEY_PREFIX: 'forum',
			}),
		).not.toBe(local);
		expect(requireConfiguredSecret(['CSRF_SECRET'], 'csrf-secret', { APP_ENV: 'local' })).not.toBe(
			local,
		);

		// Every bundled copy of the module reads one process-wide store, so a token hashed
		// through one package entry verifies through another.
		const store: unknown = Reflect.get(globalThis, Symbol.for('strata.developmentSecrets'));

		expect(store instanceof Map && store.get(JSON.stringify(['strata', 'jwt-secret']))).toBe(local);
		expect(
			requireConfiguredSecret(['JWT_SECRET'], 'jwt-secret', {
				APP_ENV: 'local',
				JWT_SECRET: ' configured ',
			}),
		).toBe('configured');
		expect(() =>
			requireConfiguredSecret(['JWT_SECRET'], 'jwt-secret', { NODE_ENV: 'production' }),
		).toThrow(/JWT_SECRET must be set outside development/);
		expect(() =>
			requireConfiguredSecret(['JWT_SECRET'], 'jwt-secret', { APP_ENV: 'staging' }),
		).toThrow(/JWT_SECRET must be set outside development/);
		expect(() => requireConfiguredSecret(['JWT_SECRET'], 'jwt-secret', {})).toThrow(
			/JWT_SECRET must be set outside development/,
		);
		// An API-only app satisfies the CSRF key with CSRF_SECRET, so the error names it too.
		expect(() =>
			requireConfiguredSecret(['SESSION_SECRET', 'CSRF_SECRET'], 'csrf-secret', {
				APP_ENV: 'production',
			}),
		).toThrow(
			'One of SESSION_SECRET, CSRF_SECRET must be set outside development. Do not derive secrets from the app name.',
		);
	});
});
