import { expect, test } from 'bun:test';

import { type ApplicationAuthServices, defineApp } from '@getstrata/bootstrap/application';
import {
	createMailRecorder,
	resetTestDatabase,
	runTestSchedule,
	testEnvironment,
} from '@getstrata/bootstrap/testing';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { Schedule } from '@getstrata/core/scheduler/schedule';

import { createTestFixtures } from '../../../src/bootstrap/testing/fixtures';

const input = {
	APP_DATABASE_URL: 'postgres://runtime@db/development',
	TEST_DATABASE_URL: 'postgres://runtime@db/disposable',
	TEST_MIGRATION_DATABASE_URL: 'postgres://owner@db/disposable',
	TEST_OPERATIONS_DATABASE_URL: 'postgres://ops@db/disposable',
};

test('reset requires the original dedicated test inputs and forwards their selected roles', async () => {
	const fresh = async (environment: Readonly<Record<string, string | undefined>>) => {
		calls.push(environment);
	};

	const calls: Parameters<typeof fresh>[0][] = [];

	await expect(
		resetTestDatabase(
			{ fresh },
			{ ...input, TEST_OPERATIONS_DATABASE_URL: undefined },
			{ rls: true },
		),
	).rejects.toThrow('TEST_OPERATIONS_DATABASE_URL');
	await expect(
		resetTestDatabase(
			{ fresh },
			{ ...input, TEST_DATABASE_URL: input.APP_DATABASE_URL },
			{ rls: false },
		),
	).rejects.toThrow('test database');
	expect(calls).toHaveLength(0);
	await resetTestDatabase({ fresh }, input, { rls: true });
	expect(calls).toEqual([
		expect.objectContaining({
			APP_DATABASE_URL: input.TEST_DATABASE_URL,
			MIGRATION_DATABASE_URL: input.TEST_MIGRATION_DATABASE_URL,
			OPERATIONS_DATABASE_URL: input.TEST_OPERATIONS_DATABASE_URL,
		}),
	]);
});

test('Redis is opt-in and rejects an application endpoint under different credentials', () => {
	const redis = { cache: true, queue: true };

	const configured = { ...input, TEST_REDIS_URL: 'redis://127.0.0.1:6380' };

	expect(testEnvironment(configured, { rls: true })).toMatchObject({
		LOG_LEVEL: 'warn',
		REDIS_URL: '',
		QUEUE_DRIVER: 'sync',
		CACHE_DRIVER: 'array',
	});
	expect(testEnvironment(configured, { rls: true, redis })).toMatchObject({
		REDIS_URL: configured.TEST_REDIS_URL,
		QUEUE_DRIVER: 'redis',
		CACHE_DRIVER: 'redis',
	});
	expect(() =>
		testEnvironment(
			{ ...configured, REDIS_URL: 'rediss://user:other@localhost:6380/1' },
			{ rls: true, redis },
		),
	).toThrow('separate Redis server');
	expect(() => testEnvironment(input, { rls: true, redis })).toThrow('TEST_REDIS_URL');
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
	await expect(fixtures.users.create()).rejects.toThrow('defineApp.auth.accounts');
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

	const app = defineApp({
		root: '/unused',
		frontend: 'api',
		tenancy: 'none',
		models: [],
		outbox: { listeners: [] },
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
		FEATURE_MFA: 'false',
		DATABASE_URL: 'postgres://runtime@db/development',
	};

	// The definition snapshots application rules before any boot or configuration check.
	environmentSchema.REPORT_TOKEN.required = false;
	expect(() => app.checkEnvironment(environment)).toThrow('REPORT_TOKEN');
	await expect(app.createApp({ environment })).rejects.toThrow('REPORT_TOKEN');
	await expect(
		app.createApp({ environment: { ...environment, REPORT_TOKEN: 'synthetic' }, testing: {} }),
	).rejects.toThrow('dedicated database');
	expect(provisioned).toBe(false);
});
