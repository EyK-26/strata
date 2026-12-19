import { expect, test } from 'bun:test';

import { assertRlsLiveDatabaseRole } from '@getstrata/bootstrap/secretsGuard';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { defineModel, field } from '@getstrata/core/database/model';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { Job } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { createIdentityQueue } from '@getstrata/core/queue/queueHandoff';
import { ResilientQueue } from '@getstrata/core/queue/resilientQueue';
import { createApplication } from '@getstrata/core/runtime/application';

import { assertOperationsDatabase } from '../../src/bootstrap/operationsDatabase';
import { RedisStreamsQueue } from '../../src/core/queue/redisStreams';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

class RegisteredRecord extends defineModel({
	table: 'diagnostic_records',
	fields: { id: field.number() },
}) {}

class MissingRecord extends defineModel({
	table: 'diagnostic_missing',
	fields: { id: field.number() },
}) {}

test('model lookup and relation errors identify the declaration before SQL', async () => {
	const application = createApplication({
		providers: [],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: UNOPENED_POSTGRES },
			models: [RegisteredRecord],
		}),
	});

	await application.start();
	try {
		await application.run((scope) => {
			const database = scope.resolve(DATABASE_SESSION_TOKEN);

			expect(() => database.model(MissingRecord)).toThrow('MissingRecord');
			const record = database.model(RegisteredRecord).newRecord({});

			expect(() => record.hasMany('MissingRelation')).toThrow('MissingRelation');
			expect(() => record.hasMany('MissingRelation')).toThrow('RegisteredRecord');
		});
	} finally {
		expect((await application.stop()).successful).toBe(true);
	}
});

class UnnamedJob extends Job {
	async handle(): Promise<void> {
		throw new Error('Unregistered business code must not execute.');
	}
}

class DeclaredJob extends UnnamedJob {
	static override readonly jobName = 'diagnostics.declared';
}

test('every job admission path names unregistered jobs before business work', async () => {
	const registry = new JobRegistry();

	const local = new ResilientQueue(
		{
			runAttempt: async () => {
				throw new Error('Unexpected attempt');
			},
			recordFailure: async () => {
				throw new Error('Unexpected failure record');
			},
			recordRetryFailure: async () => {
				throw new Error('Unexpected retry record');
			},
		},
		registry,
		{ maxAttempts: 1, backoffMs: 0 },
	);

	const redis = new RedisStreamsQueue('redis://127.0.0.1:1', registry);

	const identity = createIdentityQueue(
		{
			async dispatch() {
				throw new Error('Unexpected dispatch');
			},
		},
		registry,
		{
			seal() {
				throw new Error('Unexpected handoff');
			},
			verify() {
				throw new Error('Unexpected verification');
			},
		},
		{ actor: { kind: 'system', policy: 'diagnostics.test' } },
	);

	try {
		for (const queue of [local, redis, identity]) {
			await expect(queue.dispatch(new UnnamedJob(), {})).rejects.toThrow('UnnamedJob');
			await expect(queue.dispatch(new DeclaredJob(), {})).rejects.toThrow('diagnostics.declared');
		}

		expect(registry.names()).toEqual([]);
	} finally {
		await local.close();
		redis.close();
	}
});

test('main role errors name both logins without exposing credentials', async () => {
	const environment = {
		APP_ENV: 'local',
		TENANCY_DRIVER: 'rls',
		APP_DATABASE_URL: 'postgres://runtime_user:private-password@private-host/private-db',
	};

	const failure = await assertRlsLiveDatabaseRole(environment, async () => ({
		rolname: 'different_user',
		rolsuper: false,
		rolbypassrls: false,
		owns_rls_tables: false,
		has_privileged_membership: false,
	})).catch((error: unknown) => error);

	expect(String(failure)).toContain('APP_DATABASE_URL');
	expect(String(failure)).toContain('runtime_user');
	expect(String(failure)).toContain('different_user');
	expect(String(failure)).not.toContain('private-password');
	expect(String(failure)).not.toContain('private-host');

	const inspection = await assertRlsLiveDatabaseRole(environment, async () => {
		throw new Error(environment.APP_DATABASE_URL);
	}).catch((error: unknown) => error);

	expect(String(inspection)).toContain('runtime_user');
	expect(String(inspection)).not.toContain('private-password');
});

test('operations role errors name logins and retain redaction and cleanup', async () => {
	let closed = 0;

	const failure = await assertOperationsDatabase(
		{
			url: 'postgres://configured_ops:private-password@private-host/private-db',
		},
		() => ({
			async unsafe() {
				return [
					{
						login_role: 'connected_ops',
						database_name: 'private-db',
						bypass_rls: true,
						administrative: false,
						role_admin: false,
						session_role: true,
						tenant_exists: false,
						runtime_isolated: true,
					},
				];
			},
			close() {
				closed++;
			},
		}),
	).catch((error: unknown) => error);

	expect(String(failure)).toContain('OPERATIONS_DATABASE_URL');
	expect(String(failure)).toContain('configured_ops');
	expect(String(failure)).toContain('connected_ops');
	expect(String(failure)).not.toContain('private-password');
	expect(String(failure)).not.toContain('private-host');
	expect(closed).toBe(1);
});
