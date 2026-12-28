/**
 * Who sees and writes an account, its sessions and its one-time tokens under row-level security.
 * The settings are the ones a transaction of the application makes; every statement runs as the
 * login the application runs as.
 */
import { describe, expect, test } from 'bun:test';

import type { SQL, TransactionSQL } from 'bun';

import {
	type AccountDatabase,
	type AccountScope,
	enterScope,
	outcomeOf,
	valuesOf,
	withAccountDatabase,
} from '../helpers/accountDatabase';

const REFUSED = '42501';

const FOREIGN_KEY = '23503';

const WORKSPACE_A = { workspace: '1' };

/** Workspace A and account 6, as a flow that makes the account a member names both. */
const ADDING_6 = { workspace: '1', identifier: '6' };

/**
 * Workspaces 1 (A), 2 (B) and 3, and seven accounts: 1 owns A, 2 is invited to A, 3 is suspended
 * in A, 4 owns B, 5 is a member of both, 6 of none, and 7 was removed from A.
 */
async function seed(admin: SQL) {
	await admin.unsafe(`
		INSERT INTO workspaces (slug) VALUES ('a'), ('b'), ('c');
		INSERT INTO users (name, email, email_lookup, password, updated_at)
			SELECT 'Account ' || id, 'u' || id || '@example.test', 'u' || id || '@example.test', 'x', '2020-01-01'
			FROM generate_series(1, 7) id;
		INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES
			(1, 1, 'owner', 'active'), (1, 2, 'member', 'invited'), (1, 3, 'member', 'suspended'),
			(2, 4, 'owner', 'active'), (1, 5, 'member', 'active'), (2, 5, 'member', 'active'),
			(1, 7, 'member', 'active');
		DELETE FROM workspace_memberships WHERE user_id = 7;
		INSERT INTO sessions (id, user_id) SELECT 's' || id, id FROM users;
		INSERT INTO auth_one_time_tokens (purpose, user_id, token_hash) SELECT 'p', id, 't' || id FROM users;
	`);
}

function withAccounts(work: (database: AccountDatabase) => Promise<void>) {
	return withAccountDatabase(async (database) => {
		await seed(database.admin);
		await work(database);
	});
}

/** The workspaces each account is visible in, by account id. */
async function workspaces(sql: Pick<SQL | TransactionSQL, 'unsafe'>) {
	const rows: { id: number; found: string }[] = await sql.unsafe(
		`SELECT id, array_to_string(ARRAY(SELECT unnest(workspace_ids) ORDER BY 1), ',') AS found
			FROM users ORDER BY id`,
	);

	return Object.fromEntries(rows.map(({ id, found }) => [id, found]));
}

const SEEDED = { 1: '1', 2: '1', 3: '1', 4: '2', 5: '1,2', 6: '', 7: '' };

const membership = (workspace: number, account: number, more = '') =>
	`INSERT INTO workspace_memberships (workspace_id, user_id, role, status)
		VALUES (${workspace}, ${account}, 'member', 'active') ${more}`;

const visible = (tx: TransactionSQL) => valuesOf(tx, 'SELECT id FROM users ORDER BY id');

/** What a scope reads of the three tables, and what each kind of write to them answers. */
async function access(tx: TransactionSQL) {
	return {
		accounts: await visible(tx),
		sessions: await valuesOf(tx, 'SELECT user_id FROM sessions ORDER BY user_id'),
		tokens: await valuesOf(tx, 'SELECT user_id FROM auth_one_time_tokens ORDER BY user_id'),
		updateAccounts: await outcomeOf(tx, "UPDATE users SET name = 'changed' RETURNING 1"),
		updateSessions: await outcomeOf(tx, "UPDATE sessions SET user_agent = 'changed' RETURNING 1"),
		updateTokens: await outcomeOf(
			tx,
			"UPDATE auth_one_time_tokens SET email = 'changed' RETURNING 1",
		),
		lockAccounts: await outcomeOf(tx, 'SELECT id FROM users FOR UPDATE'),
		deleteSessions: await outcomeOf(tx, 'DELETE FROM sessions RETURNING 1'),
		deleteTokens: await outcomeOf(tx, 'DELETE FROM auth_one_time_tokens RETURNING 1'),
		insertAccount: await outcomeOf(
			tx,
			"INSERT INTO users (name, email, email_lookup, password) VALUES ('n', 'new@example.test', 'new@example.test', 'x')",
		),
		insertSession: await outcomeOf(
			tx,
			"INSERT INTO sessions (id, user_id) VALUES ('new-session', 1) RETURNING 1",
		),
		insertToken: await outcomeOf(
			tx,
			"INSERT INTO auth_one_time_tokens (purpose, user_id, token_hash) VALUES ('p', 1, 'new-token') RETURNING 1",
		),
		deleteAccounts: await outcomeOf(tx, 'DELETE FROM users WHERE id <= 7 RETURNING 1'),
	};
}

type Access = Awaited<ReturnType<typeof access>>;

const NOTHING: Access = {
	accounts: [],
	sessions: [],
	tokens: [],
	insertAccount: REFUSED,
	insertSession: REFUSED,
	insertToken: REFUSED,
	updateAccounts: 0,
	updateSessions: 0,
	updateTokens: 0,
	lockAccounts: 0,
	deleteSessions: 0,
	deleteTokens: 0,
	deleteAccounts: 0,
};

/** The account itself, whose sessions and tokens the scope of its id opens too. */
const own = (id: number): Access => ({
	...NOTHING,
	accounts: [id],
	sessions: [id],
	tokens: [id],
	insertSession: id === 1 ? 1 : REFUSED,
	insertToken: id === 1 ? 1 : REFUSED,
	updateAccounts: 1,
	updateSessions: 1,
	updateTokens: 1,
	lockAccounts: 1,
	deleteSessions: 1,
	deleteTokens: 1,
	deleteAccounts: 1,
});

test('a scope reads and writes exactly the accounts, sessions and tokens it names', () =>
	withAccounts(async ({ within }) => {
		const cases: [string, AccountScope | undefined, Access][] = [
			['no setting', undefined, NOTHING],
			['empty settings', {}, NOTHING],
			...(
				[
					['1 OR 1=1', '%'],
					['{1}', '{1}'],
					['99999999999', '1 '],
					['NULL', 'NULL'],
					['-1', '0'],
				] as const
			).map(([workspace, identifier]): [string, AccountScope, Access] => [
				`malformed settings ${workspace} and ${identifier}`,
				{ workspace, identifier },
				NOTHING,
			]),
			['workspace A', WORKSPACE_A, { ...NOTHING, accounts: [1, 2, 3, 5] }],
			['workspace B', { workspace: '2' }, { ...NOTHING, accounts: [4, 5] }],
			['a workspace without members', { workspace: '3' }, NOTHING],
			['the id of account 1', { identifier: '1' }, own(1)],
			['the id of account 4', { identifier: '4' }, own(4)],
			['the id of an account without workspaces', { identifier: '6' }, own(6)],
			[
				'the address of account 1',
				{ identifier: 'u1@example.test' },
				{ ...NOTHING, accounts: [1], updateAccounts: 1, lockAccounts: 1, deleteAccounts: 1 },
			],
			[
				'an address without an account',
				{ identifier: 'new@example.test' },
				{
					...NOTHING,
					insertAccount: 0,
				},
			],
			[
				'the id of a session',
				{ identifier: 's1' },
				{ ...NOTHING, sessions: [1], updateSessions: 1, deleteSessions: 1 },
			],
			[
				'the hash of a one-time token',
				{ identifier: 't1' },
				{ ...NOTHING, tokens: [1], updateTokens: REFUSED, deleteTokens: 1 },
			],
		];

		for (const [name, scope, expected] of cases) {
			expect({ name, ...(await within(scope, access)) }).toEqual({ name, ...expected });
		}
	}));

describe('a session or one-time token is created only by its own account', () => {
	const session = (id: string, account: number) =>
		`INSERT INTO sessions (id, user_id) VALUES ('${id}', ${account}) RETURNING 1`;

	const token = (hash: string, account: number) =>
		`INSERT INTO auth_one_time_tokens (purpose, user_id, token_hash) VALUES ('p', ${account}, '${hash}') RETURNING 1`;

	const refusals: [string, string, string][] = [
		['a scope that names a new session id', 'fresh', session('fresh', 1)],
		['a scope that names a new token hash', 'fresh', token('fresh', 1)],
		['a scope that names an existing session', 's1', session('fresh', 1)],
		['another account, whose id is the session id', '1', session('1', 4)],
		['another account, whose id is the token hash', '1', token('1', 4)],
		['the session itself, moved', 's1', "UPDATE sessions SET user_id = 4 WHERE id = 's1'"],
		['its account, moving the session', '1', "UPDATE sessions SET user_id = 4 WHERE id = 's1'"],
		[
			'the token itself, moved',
			't1',
			"UPDATE auth_one_time_tokens SET user_id = 4 WHERE token_hash = 't1'",
		],
		[
			'its account, moving the token',
			'1',
			"UPDATE auth_one_time_tokens SET user_id = 4 WHERE token_hash = 't1'",
		],
		['a session under another id', 's1', "UPDATE sessions SET id = 'fresh' WHERE id = 's1'"],
	];

	test('and every other scope is refused', () =>
		withAccounts(async ({ within }) => {
			for (const [name, identifier, statement] of refusals) {
				expect([name, await within({ identifier }, (tx) => outcomeOf(tx, statement))]).toEqual([
					name,
					REFUSED,
				]);
			}

			for (const statement of [session('fresh', 1), token('fresh', 1)]) {
				expect(await within({ identifier: '1' }, (tx) => outcomeOf(tx, statement))).toBe(1);
			}
		}));
});

test('without a workspace in scope no array matches, not even one that holds NULL', () =>
	withAccounts(async ({ admin, within }) => {
		await admin.unsafe(`
			ALTER TABLE users DISABLE TRIGGER users_workspace_ids;
			UPDATE users SET workspace_ids = '{NULL}' WHERE id = 6;
		`);

		for (const method of ['enable_seqscan', 'enable_bitmapscan']) {
			for (const [scope, expected] of [
				[undefined, []],
				[{}, []],
				[{ workspace: 'x' }, []],
				[WORKSPACE_A, [1, 2, 3, 5]],
			] as const) {
				expect(
					await within(scope, async (tx) => {
						await tx.unsafe(`SET LOCAL ${method} = off`);

						return visible(tx);
					}),
				).toEqual([...expected]);
			}
		}
	}));

test('an account is visible in a workspace from its membership to its removal, whoever writes it', () =>
	withAccounts(async ({ admin, within }) => {
		expect(await workspaces(admin)).toEqual(SEEDED);

		await within(ADDING_6, async (tx) => {
			const again = 'ON CONFLICT (workspace_id, user_id) DO';

			expect(await outcomeOf(tx, membership(1, 6, `${again} NOTHING RETURNING 1`))).toBe(1);
			await enterScope(tx, WORKSPACE_A);
			expect(await visible(tx)).toEqual([1, 2, 3, 5, 6]);
			await enterScope(tx, ADDING_6);
			// A membership changes nothing of the account.
			expect(
				await valuesOf(tx, "SELECT updated_at = '2020-01-01' FROM users WHERE id = 6"),
			).toEqual([true]);
			expect(await outcomeOf(tx, membership(1, 6, `${again} NOTHING RETURNING 1`))).toBe(0);
			expect(
				await outcomeOf(tx, membership(1, 6, `${again} UPDATE SET role = 'admin' RETURNING 1`)),
			).toBe(1);
			expect(
				await outcomeOf(
					tx,
					"UPDATE workspace_memberships SET role = 'member', status = 'suspended' WHERE user_id = 6 RETURNING 1",
				),
			).toBe(1);
			expect(
				await valuesOf(tx, 'SELECT cardinality(workspace_ids) FROM users WHERE id = 6'),
			).toEqual([1]);
			expect(
				await valuesOf(
					tx,
					"SELECT current_setting('app.workspace_id') || '|' || current_setting('app.account_identifier')",
				),
			).toEqual(['1|6']);
			await enterScope(tx, WORKSPACE_A);
			expect(
				await outcomeOf(tx, 'DELETE FROM workspace_memberships WHERE user_id = 6 RETURNING 1'),
			).toBe(1);
			expect(await visible(tx)).toEqual([1, 2, 3, 5]);
			await enterScope(tx, { workspace: '1', identifier: '999' });
			expect(await outcomeOf(tx, membership(1, 999))).toBe(FOREIGN_KEY);
		});
		expect(await workspaces(admin)).toEqual(SEEDED);

		// Several memberships of one account in one statement, and the deletion of an account and of
		// a workspace.
		await admin.unsafe(
			"INSERT INTO workspace_memberships SELECT id, 6, 'member', 'active' FROM workspaces",
		);
		expect(await workspaces(admin)).toEqual({ ...SEEDED, 6: '1,2,3' });
		await admin.unsafe('DELETE FROM users WHERE id = 5');
		await admin.unsafe('DELETE FROM workspaces WHERE id = 1');
		expect(await workspaces(admin)).toEqual({ 1: '', 2: '', 3: '', 4: '2', 6: '2,3', 7: '' });
	}));

test('a workspace adds only the account that its scope names, by its id or its address', () =>
	withAccounts(async ({ within }) => {
		for (const [identifier, account, expected] of [
			[undefined, 6, REFUSED],
			// A member already: the workspace alone does not add it again either.
			[undefined, 5, REFUSED],
			['4', 6, REFUSED],
			['u4@example.test', 6, REFUSED],
			['s6', 6, REFUSED],
			['6', 6, 1],
			['u6@example.test', 6, 1],
		] as const) {
			expect([
				identifier,
				account,
				await within({ workspace: '1', identifier }, (tx) =>
					outcomeOf(
						tx,
						membership(1, account, 'ON CONFLICT (workspace_id, user_id) DO NOTHING RETURNING 1'),
					),
				),
			]).toEqual([identifier, account, expected]);
		}

		// The account alone adds nothing, and naming it opens no other workspace.
		expect(await within({ identifier: '6' }, (tx) => outcomeOf(tx, membership(1, 6)))).toBe(
			REFUSED,
		);
		expect(await within(ADDING_6, (tx) => outcomeOf(tx, membership(2, 6)))).toBe(REFUSED);
	}));

const profile = (account: number, from = '') =>
	`INSERT INTO auth_scim_profiles (id, workspace_id, user_id, user_name, user_name_key, name)
		SELECT gen_random_uuid(), 1, ${account}, 'p${account}', 'p${account}', '{}' ${from} RETURNING 1`;

test('a directory profile is created for a member of its workspace, and outlives the membership', () =>
	withAccounts(async ({ within }) => {
		await within(WORKSPACE_A, async (tx) => {
			for (const [account, expected] of [
				[1, 1],
				[2, 1],
				[3, 1],
				[4, REFUSED],
				[6, REFUSED],
				[7, REFUSED],
			] as const) {
				expect([account, await outcomeOf(tx, profile(account))]).toEqual([account, expected]);
			}

			expect(
				await outcomeOf(tx, 'DELETE FROM workspace_memberships WHERE user_id = 3 RETURNING 1'),
			).toBe(1);
			expect(
				await outcomeOf(
					tx,
					"UPDATE auth_scim_profiles SET display_name = 'Tre' WHERE user_id = 3 RETURNING 1",
				),
			).toBe(1);

			// One statement creates both, the membership first.
			await enterScope(tx, ADDING_6);
			expect(
				await outcomeOf(
					tx,
					`WITH member AS (${membership(1, 6, 'RETURNING 1')}) ${profile(6, 'FROM member')}`,
				),
			).toBe(1);
		});
	}));

test('a row made for an account and a workspace keeps them, whoever writes it', () =>
	withAccounts(async ({ admin, owner, within }) => {
		await admin.unsafe(profile(5));

		for (const [login, database] of [
			['the application', undefined],
			['the owner', owner],
			['a superuser', admin],
		] as const) {
			for (const table of ['workspace_memberships', 'auth_scim_profiles']) {
				for (const [change, expected] of [
					['workspace_id = 3', REFUSED],
					['user_id = 6', REFUSED],
					[table === 'workspace_memberships' ? "role = 'admin'" : "display_name = 'Five'", 1],
				] as const) {
					expect([
						login,
						table,
						change,
						await within(
							{ workspace: '1', identifier: '6' },
							(tx) =>
								outcomeOf(
									tx,
									`UPDATE ${table} SET ${change} WHERE workspace_id = 1 AND user_id = 5 RETURNING 1`,
								),
							database,
						),
					]).toEqual([login, table, change, expected]);
				}
			}
		}

		expect(
			await within(
				undefined,
				(tx) => outcomeOf(tx, 'UPDATE sessions SET user_id = 6 WHERE user_id = 5 RETURNING 1'),
				admin,
			),
		).toBe(REFUSED);
	}));

test('an account accepts no invitation that is older than its removal', () =>
	withAccounts(async ({ admin, within }) => {
		await admin.unsafe(`
			INSERT INTO workspace_invitations (workspace_id, email_lookup, email, role, created_at, expires_at)
				SELECT 1, email_lookup, email, 'admin', now() - interval '2 hours', now() + interval '1 day'
				FROM users WHERE id IN (2, 7);
			UPDATE workspace_memberships SET role = 'member' WHERE user_id = 2;
		`);

		for (const [removed, expected] of [
			['1 hour', REFUSED],
			['2 hours', REFUSED],
			['3 hours', 1],
		] as const) {
			await admin.unsafe(`
				INSERT INTO workspace_removals (workspace_id, user_id, removed_at)
					SELECT i.workspace_id, u.id, i.created_at + interval '2 hours' - interval '${removed}'
					FROM workspace_invitations i JOIN users u USING (email_lookup)
				ON CONFLICT (workspace_id, user_id) DO UPDATE SET removed_at = EXCLUDED.removed_at
			`);

			for (const [account, accept] of [
				[
					'7',
					"INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES (1, 7, 'admin', 'active') RETURNING 1",
				],
				[
					'2',
					"UPDATE workspace_memberships SET role = 'admin', status = 'active' WHERE user_id = 2 RETURNING 1",
				],
			] as const) {
				expect([
					removed,
					account,
					await within({ identifier: account }, (tx) => outcomeOf(tx, accept)),
				]).toEqual([removed, account, expected]);
			}
		}
	}));

/** Two connections change the memberships of one account; the second starts before the first ends. */
test.each([
	['two workspaces add it', 6, membership(1, 6), 1, membership(2, 6), 2, '1,2'],
	[
		'one removes it while another adds it',
		5,
		'DELETE FROM workspace_memberships WHERE user_id = 5',
		1,
		membership(3, 5),
		3,
		'2,3',
	],
	[
		'one workspace removes it and adds it again',
		5,
		'DELETE FROM workspace_memberships WHERE user_id = 5',
		1,
		membership(1, 5, 'ON CONFLICT (workspace_id, user_id) DO NOTHING'),
		1,
		'1,2',
	],
	[
		'two workspaces remove it',
		5,
		'DELETE FROM workspace_memberships WHERE user_id = 5',
		1,
		'DELETE FROM workspace_memberships WHERE user_id = 5',
		2,
		'',
	],
	[
		'one workspace adds it twice',
		6,
		membership(1, 6),
		1,
		membership(1, 6, 'ON CONFLICT (workspace_id, user_id) DO NOTHING'),
		1,
		'1',
	],
] as const)(
	'the workspaces of an account equal its memberships after %s at once',
	(_name, account, first, firstWorkspace, second, secondWorkspace, expected) =>
		withAccounts(async ({ admin, runtime }) => {
			const [left, right] = [await runtime().reserve(), await runtime().reserve()];

			try {
				for (const [connection, workspace] of [
					[left, firstWorkspace],
					[right, secondWorkspace],
				] as const) {
					await connection.unsafe('BEGIN');
					await enterScope(connection, {
						workspace: String(workspace),
						identifier: String(account),
					});
				}

				const [backend] = await valuesOf(right, 'SELECT pg_backend_pid()');

				await left.unsafe(first);
				const waiting = right.unsafe(second).execute();

				let ended = false;

				const end = () => {
					ended = true;
				};

				void waiting.then(end, end);

				while (
					!ended &&
					(await valuesOf(admin, `SELECT cardinality(pg_blocking_pids(${backend})) > 0`))[0] !==
						true
				) {
					await Bun.sleep(2);
				}

				expect(ended).toBeFalse();

				await left.unsafe('COMMIT');
				await waiting;
				await right.unsafe('COMMIT');
			} finally {
				left.release();
				right.release();
			}

			expect((await workspaces(admin))[account]).toBe(expected);
			expect(
				(
					await valuesOf(
						admin,
						`SELECT workspace_id FROM workspace_memberships WHERE user_id = ${account} ORDER BY 1`,
					)
				).join(','),
			).toBe(expected);
		}),
);

test('only the memberships of an account write its list of workspaces', () =>
	withAccounts(async ({ admin, owner, within }) => {
		const lists = ['{}', '{1}', '{1,2,3}', '{{1,2},{3,4}}'];

		for (const list of lists) {
			for (const scope of [
				{ identifier: '6' },
				{ identifier: 'u6@example.test' },
				{ workspace: '1', identifier: '6' },
			]) {
				expect([
					list,
					scope,
					await within(scope, (tx) =>
						outcomeOf(
							tx,
							`UPDATE users SET name = 'changed', workspace_ids = '${list}' WHERE id = 6 RETURNING 1`,
						),
					),
				]).toEqual([list, scope, REFUSED]);
			}
		}

		// A workspace changes no account, and an account no other one.
		for (const scope of [WORKSPACE_A, { identifier: '4' }]) {
			expect(
				await within(scope, (tx) =>
					outcomeOf(tx, "UPDATE users SET workspace_ids = '{}' WHERE id = 1 RETURNING 1"),
				),
			).toBe(0);
		}

		const created = (list: string) =>
			`INSERT INTO users (name, email, email_lookup, password, workspace_ids)
				VALUES ('n', 'new@example.test', 'new@example.test', 'x', '${list}') RETURNING 1`;

		const registering = { identifier: 'new@example.test' };

		for (const [list, expected] of lists.map((list) => [list, list === '{}' ? 1 : REFUSED])) {
			expect([
				list,
				await within(registering, (tx) => outcomeOf(tx, created(String(list)))),
			]).toEqual([list, expected]);
		}

		// The owner of the tables and a superuser write it no more than the application does.
		for (const database of [undefined, owner, admin]) {
			for (const statement of [
				created('{2}'),
				"UPDATE users SET workspace_ids = '{2}' WHERE id = 6 RETURNING 1",
				`INSERT INTO users (id, name, email, email_lookup, password)
					VALUES (6, 'n', 'n', 'u6@example.test', 'x')
					ON CONFLICT (id) DO UPDATE SET workspace_ids = '{2}' RETURNING 1`,
			]) {
				expect([
					statement,
					await within(
						statement.startsWith('INSERT INTO users (name') ? registering : { identifier: '6' },
						(tx) => outcomeOf(tx, statement),
						database,
					),
				]).toEqual([statement, REFUSED]);
			}
		}
	}));

test('a setting that is no id names no workspace, and an empty one no account', () =>
	withAccounts(async ({ within }) => {
		const named = (tx: TransactionSQL) =>
			tx.unsafe(
				'SELECT app_current_workspace_id() AS workspace, app_account_identifier() AS identifier',
			);

		for (const [value, workspace] of [
			[undefined, null],
			['', null],
			['abc', null],
			['1.5', null],
			['99999999999', null],
			[' 7 ', 7],
			['0', 0],
			['-1', -1],
		] as const) {
			const scope = value === undefined ? undefined : { workspace: value, identifier: value };

			expect([value, ...(await within(scope, named))]).toEqual([
				value,
				{ workspace, identifier: value || null },
			]);
		}
	}));

describe('the invitations of an account', () => {
	const invite = (workspaces: string) => `
		INSERT INTO workspace_invitations (workspace_id, email_lookup, email, role, created_at, expires_at)
			SELECT w, email_lookup, email, 'member', now(), now() + interval '1 day'
			FROM users, unnest(ARRAY[${workspaces}]) w WHERE id = 2`;

	const found = (tx: TransactionSQL) =>
		valuesOf(tx, 'SELECT workspace_id FROM workspace_invitations ORDER BY workspace_id');

	test('are read by the scope that names its id exactly as it is written', () =>
		withAccounts(async ({ admin, within }) => {
			await admin.unsafe(invite('1, 2'));

			expect(await within({ identifier: '2' }, found)).toEqual([1, 2]);

			// The workspace shows the account to all of these, and its own invitation.
			for (const identifier of ['', ' 2', '02', '+2', '0x2', '5']) {
				expect([identifier, await within({ workspace: '1', identifier }, found)]).toEqual([
					identifier,
					[1],
				]);
			}
		}));

	test('are found without reading the other members of the workspace in scope', () =>
		withAccounts(async ({ admin, within }) => {
			await admin.unsafe(`${invite('1, 2')}; 
				INSERT INTO users (name, email, email_lookup, password)
					SELECT 'n', 'm' || n, 'm' || n, 'x' FROM generate_series(1, 2000) n;
				INSERT INTO workspace_memberships (workspace_id, user_id, role, status)
					SELECT 1, id, 'member', 'active' FROM users WHERE email LIKE 'm%';
				ANALYZE`);

			// The accounts this connection has read so far.
			const read = async (tx: TransactionSQL) =>
				Number(
					(
						await valuesOf(
							tx,
							"SELECT seq_tup_read + idx_tup_fetch FROM pg_stat_xact_user_tables WHERE relname = 'users'",
						)
					)[0],
				);

			for (const identifier of ['', '2']) {
				await within({ workspace: '1', identifier }, async (tx) => {
					const before = await read(tx);

					await found(tx);
					expect((await read(tx)) - before).toBeLessThan(5);
				});
			}
		}));
});
