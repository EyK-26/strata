import { describe, expect, test } from 'bun:test';

import { hasMany } from '@getstrata/core/database/relationships';
import { ValidationError } from '@getstrata/core/errors/http';
import { readClientIp } from '@getstrata/core/http/clientIp';
import { NO_PROXY_TRUST, proxyTrustFromEnvironment } from '@getstrata/core/http/proxyTrust';
import { createdResponse, jsonResponse, withErrorHandling } from '@getstrata/core/http/response';
import {
	isRlsTenancy,
	isTenancyEnabled,
	readTenancyDriver,
} from '@getstrata/core/tenant/tenancyConfig';

describe('published subpath surface', () => {
	test('http/response exports JSON helpers', () => {
		expect(typeof jsonResponse).toBe('function');
		expect(typeof createdResponse).toBe('function');
		expect(typeof withErrorHandling).toBe('function');
		expect(jsonResponse({ ok: true }).status).toBe(200);
	});

	test('errors/http exports ValidationError for instanceof checks', () => {
		expect(new ValidationError()).toBeInstanceOf(ValidationError);
	});

	test('database/relationships exports relation helpers', () => {
		expect(typeof hasMany).toBe('function');
	});

	test('http/clientIp and http/proxyTrust export the client address helpers', () => {
		expect(readClientIp()).toBeUndefined();
		expect(proxyTrustFromEnvironment({}).proxies).toEqual([]);
		expect(NO_PROXY_TRUST.trustsForwardedHost('127.0.0.1')).toBe(false);
	});

	test('tenant/tenancyConfig exports rls and none and rejects an unknown mode', () => {
		expect(readTenancyDriver({})).toBe('rls');
		expect(isTenancyEnabled({ TENANCY_DRIVER: 'none' })).toBe(false);
		expect(isRlsTenancy({ TENANCY_DRIVER: 'rls' })).toBe(true);
		expect(isTenancyEnabled({ TENANCY_DRIVER: 'rls' })).toBe(true);
		expect(() => readTenancyDriver({ TENANCY_DRIVER: 'schema' })).toThrow('TENANCY_DRIVER');
	});
});

test('adapter internals remain available only on their dedicated subpaths', async () => {
	const core = await import('../../src/framework/public-api.ts');

	const moved: Array<[object, string[]]> = [
		[await import('@getstrata/core/auth/authContext'), ['authContext']],
		[await import('@getstrata/core/auth/membershipContext'), ['membershipContext']],
		[await import('@getstrata/core/http/requestMetaContext'), ['requestMetaContext']],
		[await import('@getstrata/core/tenant/tenantContext'), ['tenantContext']],
		[await import('@getstrata/core/tracing/traceContext'), ['traceContextStorage']],
		[await import('@getstrata/core/auth/scimAuthMiddleware'), ['createScimAuthenticator']],
		[
			await import('@getstrata/core/runtime/appKeyPrefix'),
			['otelServiceName', 'siemEventType', 'smtpEhloHost'],
		],
		[
			await import('@getstrata/core/database/query'),
			[
				'buildAdvancedWhereClause',
				'buildJoinClause',
				'buildOrderByClause',
				'buildQueryWhereClause',
				'buildWhereClause',
				'parseQualifiedColumn',
				'qualifyColumn',
				'resolveQualifiedColumn',
				'resolveSoftDeleteColumn',
			],
		],
		[
			await import('@getstrata/core/lifecycle/gracefulShutdown'),
			['lifecycleEnvSchema', 'shutdownTimeoutWithMargin'],
		],
		[await import('@getstrata/core/scheduler/schedule'), ['schedulerEnvSchema']],
		[
			await import('@getstrata/core/storage/storage'),
			['storageEnvSchema', 'snapshotStorageConfig'],
		],
		[await import('@getstrata/core/mail/mailer'), ['snapshotSmtpConfig', 'buildSmtpPayload']],
		[
			await import('@getstrata/core/tenant/enableTenantRls'),
			['generatedRlsBootstrapSql', 'RLS_HELPER_SQL'],
		],
	];

	for (const [module, names] of moved) {
		for (const name of names) {
			expect(name in core, name).toBe(false);
			expect(name in module, name).toBe(true);
		}
	}
});

test('bootstrap exposes one root name per queue token and database health check', async () => {
	const bootstrap = await import('../../src/bootstrap/public-api.ts');

	const config = await import('@getstrata/bootstrap/config');

	const health = await import('@getstrata/bootstrap/health');

	expect('CORE_QUEUE_TOKEN' in bootstrap).toBe(false);
	expect(bootstrap.APPLICATION_QUEUE).toBe(config.CORE_QUEUE_TOKEN);
	expect(bootstrap.pingDatabase).toBe(health.pingDatabase);
});

test('Core owns secured route model binding', async () => {
	const bootstrap = await import('../../src/bootstrap/public-api.ts');

	const core = await import('../../src/framework/public-api.ts');

	const routeBinding = await import('@getstrata/core/http/securedRouteModelBinding');

	expect('securedBindRouteModel' in bootstrap).toBe(false);
	expect('securedBindRouteModelByKey' in bootstrap).toBe(false);
	expect(core.securedBindRouteModel).toBe(routeBinding.securedBindRouteModel);
	expect(core.securedBindRouteModelByKey).toBe(routeBinding.securedBindRouteModelByKey);
});
