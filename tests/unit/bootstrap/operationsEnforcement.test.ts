import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';

import { InvalidateCacheTagsJob } from '#core/jobs/invalidateCacheTagsJob';
import { runWithWorkspace } from '#core/workspace/workspaceContext';

import { composeApplication } from '../../../src/bootstrap/application/compose';
import { workspaceQueueIdentity } from '../../../src/bootstrap/application/services.ts';
import { defineAuth } from '../../../src/bootstrap/auth/accounts';
import { assertRlsLiveDatabaseRole } from '../../../src/bootstrap/secretsGuard.ts';
import type { PersistenceInvocation } from '../../../src/core/contracts/persistence.ts';
import { applicationServices } from '../../helpers/applicationServices';
import { User } from '../../helpers/definedUser';

const runtimeUrl =
	'postgresql://runtime:runtime-enforcement-secret-of-sufficient-length@127.0.0.1:1/enforcement';

const operationsUrl =
	'postgresql://operations:operations-enforcement-secret-of-sufficient-length@127.0.0.1:1/enforcement';

function fixture(workspaces?: true) {
	const effects = { drivers: 0, construction: 0 };

	const app = composeApplication(
		{
			name: 'test',
			...(workspaces
				? { workspaces, auth: defineAuth({ model: User, guards: ['api'], mfa: false }) }
				: {}),
			mail: () => {
				effects.drivers++;
				throw new Error('Rejected configuration must not create a driver.');
			},
		},
		{ root: tmpdir() },
	);

	return { app, effects };
}

function environment(APP_ENV: string) {
	return {
		APP_ENV,
		APP_URL: 'https://operations-enforcement.example.test',
		APP_DATABASE_URL: runtimeUrl,
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		STORAGE_DRIVER: 'local',
		MAIL_DRIVER: 'smtp',
		MAIL_HOST: 'smtp.example.test',
		MAIL_FROM: 'noreply@example.test',
		OTEL_SDK_DISABLED: 'true',
		AUTH_DEV_HEADERS: 'false',
		WORKSPACE_DEV_HEADERS: 'false',
		TOKEN_HASH_PEPPER: 'p'.repeat(48),
		SESSION_SECRET: 's'.repeat(48),
		SIGNED_URL_SECRET: 'g'.repeat(48),
	};
}

for (const APP_ENV of ['development', 'test', 'production', 'staging']) {
	test(`every ${APP_ENV} boot with workspaces requires explicit operations before side effects`, async () => {
		for (const mode of ['command', 'http', 'worker', 'outbox-worker'] as const) {
			const { app, effects } = fixture(true);

			await expect(
				app.boot({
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
					? 'Missing required settings: OPERATIONS_DATABASE_URL'
					: 'requires an explicit OPERATIONS_DATABASE_URL',
			);
			expect(effects).toEqual({ drivers: 0, construction: 0 });
		}
	});
}

test('a boot without workspaces refuses an operations URL before opening any privileged connection', async () => {
	const { app, effects } = fixture();

	await expect(
		app.boot({
			environment: { ...environment('test'), OPERATIONS_DATABASE_URL: operationsUrl },
			migrate: true,
		}),
	).rejects.toThrow('only supported in an application with workspaces');
	expect(effects).toEqual({ drivers: 0, construction: 0 });
});

test('application services cannot fall back to main or accept privileged authority without workspaces', () => {
	const invoke: PersistenceInvocation = async () => {
		throw new Error('No persistence work is allowed during configuration.');
	};

	const operations: PersistenceInvocation = (...args) => invoke(...args);

	for (const options of [{}, { operations: invoke }]) {
		expect(() =>
			applicationServices({}, invoke, tmpdir(), { ...options, workspaces: true }),
		).toThrow('requires an isolated operations invocation');
	}

	expect(() => applicationServices({}, invoke, tmpdir(), { operations })).toThrow(
		'only supported in an application with workspaces',
	);
	expect(() =>
		applicationServices({ OPERATIONS_DATABASE_URL: operationsUrl }, invoke, tmpdir()),
	).toThrow('only supported in an application with workspaces');

	expect(() =>
		applicationServices(
			{
				APP_ENV: 'test',
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				TOKEN_HASH_PEPPER: 'p'.repeat(48),
			},
			invoke,
			tmpdir(),
			{ operations, workspaces: true },
		),
	).not.toThrow();
});

test('the existing main-role guard rejects a remapped live login despite safe role flags', async () => {
	await expect(
		assertRlsLiveDatabaseRole({ APP_DATABASE_URL: runtimeUrl }, async () => ({
			rolname: 'other_runtime',
			rolsuper: false,
			rolbypassrls: false,
			owns_rls_tables: false,
			has_privileged_membership: false,
		})),
	).rejects.toThrow('does not match its configured login');
	await expect(
		assertRlsLiveDatabaseRole({ APP_DATABASE_URL: runtimeUrl }, async () => ({
			rolname: 'runtime',
			rolsuper: false,
			rolbypassrls: false,
			owns_rls_tables: false,
			has_privileged_membership: false,
		})),
	).resolves.toBeUndefined();
});

test('workspace queue identity captures the current workspace only for application jobs', async () => {
	const identity = workspaceQueueIdentity({
		APP_ENV: 'test',
		APP_KEY_PREFIX: 'receipts',
		TOKEN_HASH_PEPPER: 'workspace-queue-pepper-fixture',
	});

	const workspace = { id: 8, slug: 'directory' };

	const job = { name: 'module.receipts', payload: { count: 3 } };

	const handoff = await runWithWorkspace(workspace, () => identity.capture(job.name, job.payload));

	expect(identity.handoff.verify({ ...job, handoff })).toEqual({
		actor: { kind: 'system', policy: 'queue.job' },
		workspace: { id: workspace.id },
	});
	expect(
		identity.handoff.verify({ ...job, handoff: identity.capture(job.name, job.payload) }),
	).toEqual({ actor: { kind: 'system', policy: 'queue.job' } });
	expect(
		await runWithWorkspace(workspace, () => identity.capture(InvalidateCacheTagsJob.jobName, {})),
	).toBeUndefined();
});
