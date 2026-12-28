import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { pruningRules } from '#bootstrap/retention';
import { createAppSchedule } from '#bootstrap/schedule';
import { createScheduledRuns, runDueScheduledTasks } from '#core/scheduler/schedule';

import { decide } from '../../packages/create-strata/src/decisions.ts';
import { exampleAppFlags } from '../../scripts/exampleApps.ts';
import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import {
	createBillingSchemaMigration,
	createWebhooksSchemaMigration,
} from '../../src/bootstrap/integrations/schema';
import {
	createFrameworkSchemaMigration,
	SCHEDULED_RUN_STATEMENT,
} from '../../src/core/database/migrations/frameworkSchema';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { defineTestApplication } from '../helpers/definedApplication';
import { User } from '../helpers/definedUser';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { createIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';
import { createOperationsRole } from '../helpers/operationsRole';
import { stubRuns } from '../helpers/scheduledRuns';

const tables = [
	'auth_one_time_tokens',
	'sessions',
	'api_tokens',
	'auth_passkey_challenges',
] as const;

test('generated credential pruning batches and retries native RLS deletes', async () => {
	const isolated = await createIsolatedPostgres('auth_pruning');

	const admin = new SQL(postgresUrlOptions(isolated.url));

	let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

	let owner: Awaited<ReturnType<typeof createNativePersistenceApplication>> | undefined;

	try {
		const plan = decide(exampleAppFlags('strata-enterprise'));

		const schema = createAccountSchemaMigration('0001_account_schema', {
			rls: plan.workspaces,
		});

		await schema.up(admin);
		await admin.unsafe(SCHEDULED_RUN_STATEMENT);

		const readIndexes = () =>
			admin.unsafe<Array<{ indexname: string; indexdef: string }>>(
				"SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename IN ($1, $2, $3, $4)",
				[...tables],
			);

		const installed = await readIndexes();

		for (const table of tables) {
			const userIndex = installed.find(({ indexname }) => indexname === `idx_${table}_user_id`);

			expect(userIndex?.indexdef).toEndWith(` ON public.${table} USING btree (user_id)`);
			expect(installed.map(({ indexname }) => indexname)).toContain(`idx_${table}_expiry`);
		}

		operations = await createOperationsRole(isolated.url);
		owner = await createNativePersistenceApplication({
			main: { url: operations.url },
		});

		const invoke = createPersistenceInvocation(owner.application);

		await invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'fixture.verify-role' } },
			async ({ database }) => {
				const [role] = await database.execute<{ rolsuper: boolean; rolbypassrls: boolean }>({
					text: 'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
					params: [],
				});

				expect(role).toEqual({ rolsuper: false, rolbypassrls: true });
			},
		);

		const quarterHour = 15 * 60 * 1_000;

		const tick = new Date((Math.floor(Date.now() / quarterHour) - 3) * quarterHour);

		const expired = new Date(tick.getTime() - 60_000);

		await admin.unsafe("INSERT INTO workspaces(id,slug) VALUES (1,'one'),(2,'two')");
		await admin.unsafe(
			"INSERT INTO users (id,name,email,email_lookup,password) VALUES (1,'One','one@test','one@test','fixture'),(2,'Two','two@test','two@test','fixture')",
		);
		await admin.unsafe(
			"INSERT INTO workspace_memberships(workspace_id,user_id,role,status) VALUES(1,1,'member','active'),(2,2,'member','active')",
		);
		await admin.unsafe(
			"INSERT INTO auth_one_time_tokens (purpose,user_id,token_hash,expires_at) VALUES ('reset',1,'expired',$1),('verify',2,'active',NOW()+interval '1 day')",
			[expired],
		);
		await admin.unsafe(
			"INSERT INTO sessions (id,user_id,expires_at) VALUES ('remove',1,$1),('locked',2,$1),('active',2,NOW()+interval '1 day')",
			[expired],
		);
		await admin.unsafe(
			"INSERT INTO api_tokens (user_id,workspace_id,name,token_hash,expires_at) SELECT 1+seq%2,1+seq%2,'batch','expired-'||seq,$1 FROM generate_series(1,1001) AS seq",
			[expired],
		);
		await admin.unsafe(
			"INSERT INTO api_tokens (user_id,workspace_id,name,token_hash,expires_at) VALUES (1,1,'active','active',NOW()+interval '1 day'),(2,2,'permanent','permanent',NULL)",
		);

		await admin.unsafe(
			"INSERT INTO auth_passkey_challenges (id,user_id,purpose,workspace_id,auth_version,expires_at) VALUES ('unowned',NULL,'session',1,0,$1),('owned',1,'register',1,1,$1),('open',NULL,'token',1,0,NOW()+interval '1 day')",
			[expired],
		);

		const remaining = async () => {
			const [counts] = await admin.unsafe<
				Array<{ one_time: number; sessions: number; tokens: number; challenges: number }>
			>(`SELECT
				(SELECT count(*)::int FROM auth_one_time_tokens) AS one_time,
				(SELECT count(*)::int FROM sessions) AS sessions,
				(SELECT count(*)::int FROM api_tokens) AS tokens,
				(SELECT count(*)::int FROM auth_passkey_challenges) AS challenges`);

			return counts;
		};

		const schedule = createAppSchedule({
			environment: {},
			auditExport: async () => 0,
			invoke: async () => {
				throw new Error('Disabled schedule must not start a system job');
			},
			pruning: {
				invoke,
				credentials: pruningRules({ accounts: true, billing: false, webhooks: false }, {})
					.credentials,
				records: [],
			},
		});

		const runs = createScheduledRuns((text, params) => admin.unsafe(text, [...params]));

		const run = (now: Date) => runDueScheduledTasks(schedule, now, { runs });

		await admin.unsafe(`REVOKE DELETE ON api_tokens FROM ${operations.role}`);
		await expect(run(tick)).rejects.toThrow();
		// Every batch commits on its own: the tables before the refused one are done.
		expect(await remaining()).toEqual({ one_time: 1, sessions: 1, tokens: 1003, challenges: 3 });
		await admin.unsafe("INSERT INTO sessions (id,user_id,expires_at) VALUES ('locked',2,$1)", [
			expired,
		]);
		await admin.unsafe(`GRANT DELETE ON api_tokens TO ${operations.role}`);
		// A failed occurrence is not run again: the next quarter hour does the rest.
		expect(await run(tick)).toBe(0);
		const next = new Date(tick.getTime() + quarterHour);

		const lock = new SQL(postgresUrlOptions(isolated.url));

		try {
			await lock.begin(async (transaction) => {
				await transaction.unsafe("SELECT id FROM sessions WHERE id = 'locked' FOR UPDATE");
				expect(await run(next)).toBe(1);
				expect(await remaining()).toEqual({
					one_time: 1,
					sessions: 2,
					tokens: 2,
					challenges: 1,
				});
			});
		} finally {
			await lock.close();
		}

		expect(await run(next)).toBe(0);
		// Only credential pruning is enabled. No heartbeat or disabled export may claim a slot.
		expect(await run(new Date(next.getTime() + quarterHour))).toBe(1);
		expect(await remaining()).toEqual({ one_time: 1, sessions: 1, tokens: 2, challenges: 1 });
		expect(await run(new Date(tick.getTime() + 3 * 24 * 60 * 60 * 1_000))).toBe(1);
		expect(await remaining()).toEqual({ one_time: 1, sessions: 1, tokens: 2, challenges: 1 });

		for (const table of tables) {
			await admin.unsafe(`DELETE FROM ${table}`);
		}

		await admin.unsafe('TRUNCATE users, workspaces CASCADE');

		await schema.down(admin);
		const remainingIndexes = (await readIndexes()).map(({ indexname }) => indexname);

		for (const table of tables) {
			expect(remainingIndexes).not.toContain(`idx_${table}_user_id`);
			expect(remainingIndexes).not.toContain(`idx_${table}_expiry`);
		}
	} finally {
		try {
			await owner?.close();
		} finally {
			try {
				await admin.close();
			} finally {
				await isolated.drop();
				await operations?.drop();
			}
		}
	}
});

/** 2,500 rows of each kind past 90 days, and beside them what has to stay. */
const HISTORY = `
INSERT INTO users (id, name, email, email_lookup, password) VALUES (1, 'One', 'one@test', 'one@test', 'fixture');
INSERT INTO stripe_customer (user_id, stripe_customer_id) VALUES (1, 'cus_one');
INSERT INTO webhooks (url, events, secret) VALUES ('https://receiver.example.test/', '*', 'fixture');
INSERT INTO failed_job (job_name, job_id, payload, exception, failed_at)
	SELECT 'job', 'old-' || n, '{}', 'x', NOW() - INTERVAL '100 days' FROM generate_series(1, 2500) n;
INSERT INTO failed_job (job_name, job_id, payload, exception, failed_at)
	VALUES ('job', 'recent', '{}', 'x', NOW() - INTERVAL '89 days');
INSERT INTO stripe_webhook_event (id, event_type, stripe_customer_id, processed_at)
	SELECT 'evt_' || n, 'invoice.paid', 'cus_one', NOW() - INTERVAL '100 days' FROM generate_series(1, 2500) n;
INSERT INTO stripe_webhook_event (id, event_type, stripe_customer_id, processed_at)
	VALUES ('evt_recent', 'invoice.paid', 'cus_one', NOW() - INTERVAL '89 days');
INSERT INTO webhook_deliveries (webhook_id, delivery_id, event, outcome, attempted_at)
	SELECT 1, 'old-' || n, 'updated', 'delivered', NOW() - INTERVAL '100 days' FROM generate_series(1, 2500) n;
INSERT INTO webhook_deliveries (webhook_id, delivery_id, event, outcome, attempted_at)
	VALUES (1, 'day-ninety', 'updated', 'delivered', NOW() - INTERVAL '90 days 12 hours');
INSERT INTO strata_outbox_event (id, name, version, payload, created_at, publication_token)
	SELECT id, 'created', 1, '{}', 0, id FROM (
		SELECT 'done-' || n AS id FROM generate_series(1, 2500) n UNION ALL SELECT 'unfinished'
	) AS events;
INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at, completed_at)
	SELECT id, 'first', 'completed', 1, 0, 1 FROM strata_outbox_event;
INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at)
	VALUES ('unfinished', 'second', 'failed', 1, 0);
`;

test('2,500 rows of each kind go in one run, and what may still be needed stays', async () => {
	const fixture = await defineTestApplication(
		{ auth: defineAuth({ model: User, guards: ['session'] }), billing: true, webhooks: true },
		'retention',
	);

	const admin = new SQL(postgresUrlOptions(fixture.database.url));

	try {
		await createFrameworkSchemaMigration('0001_framework').up(admin);
		await createAccountSchemaMigration('0001_account_schema').up(admin);
		await createBillingSchemaMigration('0002_billing').up(admin);
		await createWebhooksSchemaMigration('0003_webhooks').up(admin);

		const environment = { ...fixture.environment, KMS_ENCRYPTION_KEYRING: encryptionKeyring() };

		const app = await fixture.app.boot({ environment, mode: 'command' });

		try {
			const left = async () => {
				const [rows] = await admin.unsafe(`SELECT
					(SELECT array_agg(job_id) FROM failed_job) AS jobs,
					(SELECT array_agg(id) FROM stripe_webhook_event) AS stripe,
					(SELECT array_agg(delivery_id) FROM webhook_deliveries) AS webhooks,
					(SELECT array_agg(id) FROM strata_outbox_event) AS events`);

				return rows;
			};

			const kept = {
				jobs: ['recent'],
				stripe: ['evt_recent'],
				webhooks: ['day-ninety'],
				events: ['unfinished'],
			};

			const counts = [
				{ table: 'auth_one_time_tokens', count: 0 },
				{ table: 'sessions', count: 0 },
				{ table: 'api_tokens', count: 0 },
				{ table: 'auth_passkey_challenges', count: 0 },
				{ table: 'strata_outbox_event', count: 2500 },
				{ table: 'failed_job', count: 2500 },
				{ table: 'stripe_webhook_event', count: 2500 },
				{ table: 'webhook_deliveries', count: 2500 },
			];

			await admin.unsafe(HISTORY);
			expect(await app.prune()).toEqual(counts);
			expect(await left()).toEqual(kept);

			// The schedule does the same, once a day.
			await admin.unsafe(
				'TRUNCATE failed_job, stripe_webhook_event, webhooks, strata_outbox_event, stripe_customer, users CASCADE',
			);
			await admin.unsafe('ALTER SEQUENCE webhooks_id_seq RESTART');
			await admin.unsafe(HISTORY);

			const at = new Date(2026, 0, 2, 3, 17);

			expect(await runDueScheduledTasks(await app.schedule(), at, { runs: stubRuns() })).toBe(1);
			expect(await left()).toEqual(kept);
		} finally {
			await app.application.stop();
		}
	} finally {
		try {
			await admin.close();
		} finally {
			await fixture.cleanup();
		}
	}
});
