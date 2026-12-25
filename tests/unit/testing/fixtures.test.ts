import { expect, spyOn, test } from 'bun:test';

import { defineAuth } from '@getstrata/bootstrap/auth/accounts';
import {
	createMailRecorder,
	resetTestDatabase,
	runTestSchedule,
	testEnvironment,
} from '@getstrata/bootstrap/testing';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { Schedule } from '@getstrata/core/scheduler/schedule';

import {
	type ApplicationAuthServices,
	composeDefinition,
} from '../../../src/bootstrap/application/compose';
import * as definitions from '../../../src/bootstrap/application/definition';
import { createTestFixtures } from '../../../src/bootstrap/testing/fixtures';
import { User } from '../../helpers/definedUser';

const auth = defineAuth({ model: User, guards: ['api'] } as never);

const input = {
	APP_DATABASE_URL: 'postgres://runtime@db/development',
	TEST_DATABASE_URL: 'postgres://runtime@db/disposable',
	TEST_MIGRATION_DATABASE_URL: 'postgres://owner@db/disposable',
	TEST_OPERATIONS_DATABASE_URL: 'postgres://ops@db/disposable',
};

test('reset requires the original dedicated test inputs and forwards their selected roles', async () => {
	const calls: Readonly<Record<string, string | undefined>>[] = [];

	const composed = spyOn(definitions, 'buildApplication').mockResolvedValue({
		migrations: {
			fresh: async (environment: Readonly<Record<string, string | undefined>>) => {
				calls.push(environment);
			},
		},
	} as unknown as definitions.ComposedApplication);

	const rls = definitions.defineApplication({ name: 'shop', tenancy: 'rls', auth });

	const single = definitions.defineApplication({ name: 'shop', auth });

	try {
		await expect(
			resetTestDatabase(rls, { ...input, TEST_OPERATIONS_DATABASE_URL: undefined }),
		).rejects.toThrow('TEST_OPERATIONS_DATABASE_URL');
		await expect(
			resetTestDatabase(single, { ...input, TEST_DATABASE_URL: input.APP_DATABASE_URL }),
		).rejects.toThrow('test database');
		expect(calls).toHaveLength(0);
		await resetTestDatabase(rls, input);
		expect(calls).toEqual([
			expect.objectContaining({
				APP_DATABASE_URL: input.TEST_DATABASE_URL,
				MIGRATION_DATABASE_URL: input.TEST_MIGRATION_DATABASE_URL,
				OPERATIONS_DATABASE_URL: input.TEST_OPERATIONS_DATABASE_URL,
			}),
		]);
	} finally {
		composed.mockRestore();
	}
});

test('Redis serves only what a driver selects, on a server of its own', () => {
	const rls = { tenancy: 'rls' } as const;

	const configured = { ...input, TEST_REDIS_URL: 'redis://127.0.0.1:6380' };

	expect(testEnvironment(configured, rls)).toMatchObject({
		LOG_LEVEL: 'warn',
		REDIS_URL: '',
		QUEUE_DRIVER: 'sync',
		CACHE_DRIVER: 'array',
	});

	const selected = { ...configured, CACHE_DRIVER: 'redis', QUEUE_DRIVER: 'redis' };

	expect(testEnvironment(selected, rls)).toMatchObject({
		REDIS_URL: configured.TEST_REDIS_URL,
		QUEUE_DRIVER: 'redis',
		CACHE_DRIVER: 'redis',
	});
	expect(() =>
		testEnvironment({ ...selected, REDIS_URL: 'rediss://user:other@localhost:6380/1' }, rls),
	).toThrow('separate Redis server');
	// A selected Redis driver never falls back, and never uses the application's server.
	for (const driver of ['CACHE_DRIVER', 'QUEUE_DRIVER']) {
		expect(() =>
			testEnvironment({ ...input, [driver]: 'redis', REDIS_URL: 'redis://live:6379' }, rls),
		).toThrow('require a disposable TEST_REDIS_URL');
	}
});

test('the mail driver records detached snapshots and honors an already aborted send', async () => {
	const mail = createMailRecorder();

	const message = { to: 'recipient@example.test', subject: 'Subject', body: 'Body' };

	await mail.driver.send(message);
	message.subject = 'Updated';
	const snapshot = mail.sent();

	await expect(
		mail.driver.send({ ...message, signal: AbortSignal.abort(new Error('aborted')) }),
	).rejects.toThrow('aborted');
	expect(mail.sent()).toEqual([{ to: 'recipient@example.test', subject: 'Subject', body: 'Body' }]);
	expect(Object.isFrozen(snapshot[0])).toBe(true);
	mail.clear();
	expect(mail.sent()).toEqual([]);
	expect(snapshot).toHaveLength(1);
});

test('runTestSchedule evaluates due times and preserves lease deduplication', async () => {
	const schedule = new Schedule();

	const dates: Date[] = [];

	schedule.command('10 * * * *', 'orders', ({ scheduledAt }) => {
		dates.push(scheduledAt);
	});
	const due = new Date(2026, 9, 1, 10, 10, 30);

	expect(await runTestSchedule(schedule, new Date(2026, 9, 1, 10, 11))).toBe(0);
	expect(await runTestSchedule(schedule, due)).toBe(1);
	expect(await runTestSchedule(schedule, due)).toBe(0);
	expect(dates).toEqual([new Date(2026, 9, 1, 10, 10)]);
});

test('the test outbox drain bounds due work and retains caller failures', async () => {
	const invoke: PersistenceInvocation = () =>
		Promise.reject(new Error('Unexpected database invocation'));

	let remaining = 3;

	const capturedSignals: Array<AbortSignal | undefined> = [];

	const fixtures = createTestFixtures({
		environment: {},
		invoke,
		resolveTenant: async () => null,
		outbox: {
			async processNext(options) {
				capturedSignals.push(options?.signal);
				options?.signal?.throwIfAborted();

				return remaining-- > 0;
			},
		},
	});

	await expect(fixtures.workspaces.create()).rejects.toThrow('test operations');
	await expect(fixtures.users.create()).rejects.toThrow('defineApplication.auth.accounts');
	await expect(fixtures.outbox.drain({ maxDeliveries: 0 })).rejects.toThrow('maxDeliveries');
	const signal = new AbortController().signal;

	expect(await fixtures.outbox.drain({ maxDeliveries: 2, signal })).toEqual({
		processed: 2,
		reachedLimit: true,
	});
	expect(capturedSignals).toEqual([signal, signal]);
	expect(await fixtures.outbox.drain()).toEqual({ processed: 1, reachedLimit: false });
	await expect(
		fixtures.outbox.drain({ signal: AbortSignal.abort(new Error('aborted')) }),
	).rejects.toThrow('aborted');
});

test('application checks custom settings and refuses fixture tools before opening a development database', async () => {
	const environmentSchema = { REPORT_TOKEN: { required: true, secret: true } };

	let provisioned = false;

	const app = composeDefinition({
		root: '/unused',
		frontend: 'api',
		tenancy: 'none',
		auth: {
			token: createServiceToken<ApplicationAuthServices>('test.settings.auth'),
			create: () => {
				throw new Error('Auth creation was unexpected');
			},
		},
		database: () => ({ url: 'postgres://runtime@db/development' }),
		ensureDatabase: async () => {
			provisioned = true;
		},
		environmentSchema,
	});

	const environment = {
		APP_ENV: 'local',
		DATABASE_URL: 'postgres://runtime@db/development',
	};

	// The definition snapshots application rules before any boot or configuration check.
	environmentSchema.REPORT_TOKEN.required = false;
	expect(() => app.checkEnvironment(environment)).toThrow('REPORT_TOKEN');
	await expect(app.boot({ environment })).rejects.toThrow('REPORT_TOKEN');
	await expect(
		app.boot({ environment: { ...environment, REPORT_TOKEN: 'synthetic' }, testing: {} }),
	).rejects.toThrow('dedicated database');
	expect(provisioned).toBe(false);
});
