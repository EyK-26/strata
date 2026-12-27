import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { createAppSchedule } from '#bootstrap/schedule';
import { createScheduledRuns, runDueScheduledTasks } from '#core/scheduler/schedule';

import { decide } from '../../packages/create-strata/src/decisions.ts';
import { exampleAppFlags } from '../../scripts/exampleApps.ts';
import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';
import { SCHEDULED_RUN_STATEMENT } from '../../src/core/database/migrations/frameworkSchema';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';
import { createOperationsRole } from '../helpers/operationsRole';

const tables = [
	'auth_one_time_tokens',
	'sessions',
	'api_tokens',
	'auth_passkey_challenges',
] as const;

test('credential pruning rejects an unknown table at schedule creation', () => {
	expect(() =>
		createAppSchedule({
			environment: {},
			auditExport: async () => 0,
			invoke: async () => {
				throw new Error('Unexpected job');
			},
			// @ts-expect-error JavaScript callers must also be restricted to credential tables.
			authCredentialPruning: { tables: ['users'] },
		}),
	).toThrow('Unknown authentication credential table');
});

test('generated credential pruning batches and retries native RLS deletes', async () => {
	const isolated = await createIsolatedPostgres('auth_pruning');

	const admin = new SQL(postgresUrlOptions(isolated.url));

	let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

	let owner: Awaited<ReturnType<typeof createNativePersistenceApplication>> | undefined;

	try {
		const plan = decide(exampleAppFlags('strata-enterprise'));

		const schema = createAccountSchemaMigration('0001_account_schema', {
			rls: plan.rls,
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
			default: 'maintenance',
			connections: { maintenance: { url: operations.url } },
		});

		const invoke = createPersistenceInvocation(owner.application, 'maintenance');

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

		await admin.unsafe("INSERT INTO tenant(id,slug) VALUES (1,'one'),(2,'two')");
		await admin.unsafe(
			"INSERT INTO users (id,name,email,email_lookup,password,tenant_id) VALUES (1,'One','one@test','one@test','fixture',1),(2,'Two','two@test','two@test','fixture',2)",
		);
		await admin.unsafe(
			"INSERT INTO workspace_memberships(tenant_id,user_id,role,status) VALUES(1,1,'member','active'),(2,2,'member','active')",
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
			"INSERT INTO api_tokens (user_id,tenant_id,name,token_hash,expires_at) SELECT 1+seq%2,1+seq%2,'batch','expired-'||seq,$1 FROM generate_series(1,1001) AS seq",
			[expired],
		);
		await admin.unsafe(
			"INSERT INTO api_tokens (user_id,tenant_id,name,token_hash,expires_at) VALUES (1,1,'active','active',NOW()+interval '1 day'),(2,2,'permanent','permanent',NULL)",
		);

		await admin.unsafe(
			"INSERT INTO auth_passkey_challenges (id,user_id,purpose,workspace,auth_version,expires_at) VALUES ('unowned',NULL,'session','1',0,$1),('owned',1,'register','1',1,$1),('open',NULL,'token','1',0,NOW()+interval '1 day')",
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
			authCredentialPruning: { invoke, tables },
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

		await admin.unsafe('TRUNCATE users, tenant CASCADE');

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
}, 15_000);
