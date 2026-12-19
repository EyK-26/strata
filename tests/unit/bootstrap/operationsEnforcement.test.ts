import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';

import type { AppDefinition, ApplicationAuthServices } from '@getstrata/bootstrap/application';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { ExportAuditLogsJob } from '@getstrata/core/jobs/exportAuditLogsJob';
import { createQueueHandoff } from '@getstrata/core/queue/createAppQueue';
import { runWithTenant } from '@getstrata/core/tenant/tenantContext';

import { defineApp } from '../../../src/bootstrap/application.ts';
import {
	createApplicationServices,
	workspaceQueueIdentity,
} from '../../../src/bootstrap/application/services.ts';
import { assertRlsLiveDatabaseRole } from '../../../src/bootstrap/secretsGuard.ts';
import type { PersistenceInvocation } from '../../../src/core/contracts/persistence.ts';

const runtimeUrl =
	'postgresql://runtime:runtime-enforcement-secret-of-sufficient-length@127.0.0.1:1/enforcement';

const operationsUrl =
	'postgresql://operations:operations-enforcement-secret-of-sufficient-length@127.0.0.1:1/enforcement';

function fixture(
	tenancy: 'none' | 'rls',
	defaults: Readonly<Record<string, string | undefined>> = {},
	queueIdentity?: AppDefinition<ApplicationAuthServices>['queueIdentity'],
) {
	const effects = { auth: 0, provision: 0, migration: 0, construction: 0 };

	const app = defineApp({
		root: tmpdir(),
		queueIdentity,
		defaults,
		frontend: 'api',
		tenancy,
		models: [],
		repositories: [],
		database: (env) => ({ url: env.APP_DATABASE_URL ?? runtimeUrl }),
		ensureDatabase: async () => {
			effects.provision++;
		},
		migrate: async () => {
			effects.migration++;
		},
		outbox: { listeners: [] },
		auth: {
			token: createServiceToken<ApplicationAuthServices>('operations.enforcement'),
			create: () => {
				effects.auth++;
				throw new Error('Rejected configuration must not create auth services.');
			},
		},
	});

	return { app, effects };
}

function environment(APP_ENV: string) {
	return {
		APP_ENV,
		APP_URL: 'https://operations-enforcement.example.test',
		APP_DATABASE_URL: runtimeUrl,
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		MAIL_DRIVER: 'smtp',
		MAIL_HOST: 'smtp.example.test',
		MAIL_FROM: 'noreply@example.test',
		OTEL_SDK_DISABLED: 'true',
		AUTH_DEV_HEADERS: 'false',
		TENANT_DEV_HEADERS: 'false',
		FEATURE_API_TOKENS: 'false',
		FEATURE_MFA: 'false',
		TOKEN_HASH_PEPPER: 'p'.repeat(48),
		SESSION_SECRET: 's'.repeat(48),
		SIGNED_URL_SECRET: 'g'.repeat(48),
	};
}

for (const APP_ENV of ['development', 'test', 'production', 'staging']) {
	test(`every ${APP_ENV} RLS boot requires explicit operations before side effects`, async () => {
		for (const mode of ['command', 'http', 'worker', 'outbox-worker'] as const) {
			const handoff = createQueueHandoff({
				key: crypto.getRandomValues(new Uint8Array(32)),
				audience: 'operations',
			});

			const { app, effects } = fixture(
				'rls',
				{},
				mode === 'worker' ? { handoff, systemJobs: ['maintenance'] } : undefined,
			);

			await expect(
				app.bootstrapApp({
					mode,
					migrate: true,
					environment: {
						...environment(APP_ENV),
						// Administrative credentials never substitute operations credentials.
						MIGRATION_DATABASE_URL: operationsUrl,
					},
					onConstructed() {
						effects.construction++;
					},
				}),
			).rejects.toThrow(
				APP_ENV === 'production' || APP_ENV === 'staging'
					? 'set OPERATIONS_DATABASE_URL for RLS tenancy'
					: 'require an explicit OPERATIONS_DATABASE_URL',
			);
			expect(effects).toEqual({ auth: 0, provision: 0, migration: 0, construction: 0 });
		}
	});
}

test('overriding runtime credentials never retains an inherited operations login', async () => {
	const { app, effects } = fixture('rls', {
		DATABASE_URL: runtimeUrl,
		OPERATIONS_DATABASE_URL: operationsUrl,
	});

	await expect(app.bootstrapApp({ environment: environment('test') })).rejects.toThrow(
		'require an explicit OPERATIONS_DATABASE_URL',
	);
	expect(effects).toEqual({ auth: 0, provision: 0, migration: 0, construction: 0 });
});

for (const tenancy of ['none'] as const) {
	test(`${tenancy} boot refuses an operations URL before opening any privileged connection`, async () => {
		const { app, effects } = fixture(tenancy);

		await expect(
			app.bootstrapApp({
				environment: { ...environment('test'), OPERATIONS_DATABASE_URL: operationsUrl },
				migrate: true,
			}),
		).rejects.toThrow('only supported by RLS');
		expect(effects).toEqual({ auth: 0, provision: 0, migration: 0, construction: 0 });
	});
}

test('retired tenancy fails before boot construction or delegated service authority', () => {
	expect(() => fixture('column' as never)).toThrow('tenancy must be none or rls');
	const invoke: PersistenceInvocation = async () => {
		throw new Error('Rejected tenancy cannot invoke persistence.');
	};

	const operations: PersistenceInvocation = (...args) => invoke(...args);

	for (const options of [{}, { operations }]) {
		expect(() =>
			createApplicationServices({ TENANCY_DRIVER: 'column' }, invoke, tmpdir(), options),
		).toThrow('TENANCY_DRIVER');
	}
});

test('application services cannot fall back to main or accept privileged authority without RLS', () => {
	const invoke: PersistenceInvocation = async () => {
		throw new Error('No persistence work is allowed during configuration.');
	};

	const operations: PersistenceInvocation = (...args) => invoke(...args);

	for (const options of [{}, { operations: invoke }]) {
		expect(() =>
			createApplicationServices({ TENANCY_DRIVER: 'rls' }, invoke, tmpdir(), options),
		).toThrow('require an isolated operations invocation');
	}

	for (const TENANCY_DRIVER of ['none']) {
		expect(() =>
			createApplicationServices({ TENANCY_DRIVER }, invoke, tmpdir(), { operations }),
		).toThrow('only supported by RLS');
		expect(() =>
			createApplicationServices(
				{ TENANCY_DRIVER, OPERATIONS_DATABASE_URL: operationsUrl },
				invoke,
				tmpdir(),
			),
		).toThrow('only supported by RLS');
	}

	expect(() =>
		createApplicationServices(
			{
				APP_ENV: 'test',
				TENANCY_DRIVER: 'rls',
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				TOKEN_HASH_PEPPER: 'p'.repeat(48),
			},
			invoke,
			tmpdir(),
			{ operations },
		),
	).not.toThrow();
});

test('the existing main-role guard rejects a remapped live login despite safe role flags', async () => {
	await expect(
		assertRlsLiveDatabaseRole(
			{ TENANCY_DRIVER: 'rls', APP_DATABASE_URL: runtimeUrl },
			async () => ({
				rolname: 'other_runtime',
				rolsuper: false,
				rolbypassrls: false,
				owns_rls_tables: false,
				has_privileged_membership: false,
			}),
		),
	).rejects.toThrow('does not match its configured login');
	await expect(
		assertRlsLiveDatabaseRole(
			{ TENANCY_DRIVER: 'rls', APP_DATABASE_URL: runtimeUrl },
			async () => ({
				rolname: 'runtime',
				rolsuper: false,
				rolbypassrls: false,
				owns_rls_tables: false,
				has_privileged_membership: false,
			}),
		),
	).resolves.toBeUndefined();
});

test('malformed queue identity must not silently enable unsigned system work', () => {
	expect(() => fixture('rls', {}, JSON.parse('{"systemJobs":["maintenance"]}'))).toThrow(
		'signed handoff',
	);
});

test('queue configuration rejects a string in place of a system job allowlist', () => {
	const handoff = createQueueHandoff({
		key: crypto.getRandomValues(new Uint8Array(32)),
		audience: 'operations',
	});

	expect(() => fixture('rls', {}, { handoff, systemJobs: JSON.parse('"maintenance"') })).toThrow(
		'allowlist',
	);
});

test('workspace queue identity captures the current tenant only for application jobs', async () => {
	const identity = workspaceQueueIdentity({
		APP_ENV: 'test',
		APP_KEY_PREFIX: 'receipts',
		TOKEN_HASH_PEPPER: 'workspace-queue-pepper-fixture',
	});

	const tenant = { id: 8, slug: 'directory' };

	const job = { name: 'module.receipts', payload: { count: 3 } };

	const handoff = await runWithTenant(tenant, () => identity.capture(job.name, job.payload));

	expect(identity.handoff.verify({ ...job, handoff })).toEqual({
		actor: { kind: 'system', policy: 'queue.job' },
		tenant: { id: tenant.id },
	});
	expect(
		identity.handoff.verify({ ...job, handoff: identity.capture(job.name, job.payload) }),
	).toEqual({ actor: { kind: 'system', policy: 'queue.job' } });
	expect(
		await runWithTenant(tenant, () => identity.capture(ExportAuditLogsJob.jobName, {})),
	).toBeUndefined();
});
