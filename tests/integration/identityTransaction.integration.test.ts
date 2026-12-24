import { describe, expect, test } from 'bun:test';

import type { MetadataFactory } from '@getstrata/bootstrap/persistenceContracts';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { hashRecoveryCode } from '@getstrata/core/security/recoveryCodes';
import { generateTotp, generateTotpSecret } from '@getstrata/core/security/totp';
import { resolveTenant } from '@getstrata/core/tenant/resolveTenant';
import { createIdentifierLookups } from '@getstrata/core/tenant/scopedDatabasePolicy';

import { runSelectedModelSession } from '../../src/core/database/ormInternal';
import { User } from '../helpers/accountFlowFixture';
import { useRlsRequestApplication } from '../helpers/rlsRequestApplication';

// What resolving the identity of a request guarantees under row-level security.

/** Work the application's own tenant hooks do on the request's pool, which holds one connection. */
let onTheSamePool: () => Promise<unknown> = async () => {};

const hooks: string[] = [];

const fixture = useRlsRequestApplication({
	environment: { AUTH_BASIC_ENABLED: 'true' },
	services: {
		resolveTenant: async (id) => {
			hooks.push('tenant');
			await onTheSamePool();

			return fixture.invoke(
				{ kind: 'command', actor: { kind: 'system', policy: 'fixture.tenant' } },
				({ database }) => resolveTenant(database, id, { activeOnly: true }),
			);
		},
	},
	http: {
		publicTenancy: {
			async resolveTenantId() {
				hooks.push('host');
				await onTheSamePool();

				return 1;
			},
		},
	},
});

const read = (headers: Record<string, string>, signal?: AbortSignal) =>
	fixture.handle(new Request('http://app.test/notes', { headers, signal }));

const session = () => read({ cookie: fixture.cookie });

const bearer = () => read({ authorization: `Bearer ${fixture.token}` });

const basic = (code: string) =>
	read({
		authorization: `Basic ${btoa(`${fixture.email}:${fixture.password}`)}`,
		'x-mfa-code': code,
	});

async function one<Row>(sql: string, params: readonly unknown[] = []): Promise<Row> {
	const [row] = await fixture.admin.unsafe(sql, [...params]);

	return row as Row;
}

/** Run `work` with `change` applied, then `undo` it. */
async function changed(change: string, undo: string, work: () => Promise<void>) {
	await fixture.admin.unsafe(change);

	try {
		await work();
	} finally {
		await fixture.admin.unsafe(undo);
	}
}

/** The settings the next user of the pool's one connection finds. */
async function leftOnTheConnection() {
	const [row] = await fixture.invoke(
		{ kind: 'command', actor: { kind: 'system', policy: 'fixture.probe' } },
		({ database }) =>
			database.execute<{ tenant: string | null; identifier: string | null }>({
				text: `SELECT current_setting('app.tenant_id', true) AS tenant,
          current_setting('app.bypass_identifier', true) AS identifier`,
				params: [],
			}),
	);

	return { tenant: row?.tenant ?? '', identifier: row?.identifier ?? '' };
}

const clean = { tenant: '', identifier: '' };

/** The role the application connects as, for revoking what one lookup needs. */
async function runtimeRole() {
	const row = await one<{ grantee: string }>(
		`SELECT grantee FROM information_schema.role_table_grants
		WHERE table_name = 'workspace_memberships' AND grantee LIKE 'qrequest_%'`,
	);

	return row.grantee;
}

async function withoutMemberships(work: () => Promise<void>) {
	const role = await runtimeRole();

	await changed(
		`REVOKE SELECT ON workspace_memberships FROM ${role}`,
		`GRANT SELECT ON workspace_memberships TO ${role}`,
		work,
	);
}

function tables(statements: readonly string[]): string[] {
	return statements.flatMap((sql) =>
		[
			...sql.matchAll(
				/\b(?:FROM|UPDATE)\s+"?(sessions|api_tokens|users|workspace_memberships|tenant)\b/gi,
			),
		].map((match) => match[1]?.toLowerCase() ?? ''),
	);
}

describe('a credential is verified before anything it selects is read', () => {
	const refused = [
		{
			name: 'an expired session',
			change: "UPDATE sessions SET expires_at = now() - interval '1 minute'",
			undo: "UPDATE sessions SET expires_at = now() + interval '1 day'",
			send: session,
			only: 'sessions',
		},
		{
			name: 'an idle session',
			change: "UPDATE sessions SET last_active_at = now() - interval '1 day'",
			undo: 'UPDATE sessions SET last_active_at = now()',
			send: session,
			only: 'sessions',
		},
		{
			name: 'an expired token',
			change: "UPDATE api_tokens SET expires_at = now() - interval '1 minute'",
			undo: "UPDATE api_tokens SET expires_at = now() + interval '1 day'",
			send: bearer,
			only: 'api_tokens',
		},
	];

	for (const { name, change, undo, send, only } of refused) {
		test(`${name} reaches no user, membership or workspace`, () =>
			changed(change, undo, async () => {
				const exchange = await fixture.counter.record(send);

				expect(exchange.result.status).toBe(401);
				expect([...new Set(tables(exchange.statements))]).toEqual([only]);
			}));
	}
});

describe('a change to the account applies to the next request', () => {
	const changes = [
		{
			name: 'a deactivated user',
			change: 'UPDATE users SET is_active = false',
			undo: 'UPDATE users SET is_active = true',
			status: { session: 401, bearer: 401 },
		},
		{
			name: 'a changed credential epoch',
			change: 'UPDATE users SET auth_version = auth_version + 1',
			undo: 'UPDATE users SET auth_version = auth_version - 1',
			status: { session: 401, bearer: 200 },
		},
		{
			name: 'a removed membership',
			change: "UPDATE workspace_memberships SET status = 'invited'",
			undo: "UPDATE workspace_memberships SET status = 'active'",
			status: { session: 403, bearer: 403 },
		},
		{
			name: 'a suspended workspace',
			change: "UPDATE tenant SET status = 'suspended' WHERE id = 1",
			undo: "UPDATE tenant SET status = 'active' WHERE id = 1",
			status: { session: 403, bearer: 403 },
		},
	];

	for (const { name, change, undo, status } of changes) {
		test(name, async () => {
			expect((await session()).status).toBe(200);
			expect((await bearer()).status).toBe(200);
			await changed(change, undo, async () => {
				expect((await session()).status).toBe(status.session);
				expect((await bearer()).status).toBe(status.bearer);
			});
		});
	}

	test('a revoked session or token', async () => {
		await fixture.admin.unsafe('CREATE TABLE revoked_sessions AS TABLE sessions');
		await changed(
			'DELETE FROM sessions',
			'INSERT INTO sessions TABLE revoked_sessions',
			async () => {
				expect((await session()).status).toBe(401);
			},
		);
		await changed(
			"UPDATE api_tokens SET token_hash = 'revoked-' || token_hash",
			"UPDATE api_tokens SET token_hash = replace(token_hash, 'revoked-', '')",
			async () => {
				expect((await bearer()).status).toBe(401);
			},
		);
	});
});

describe('a refused request keeps what verifying its credential wrote', () => {
	const removed = [
		"UPDATE workspace_memberships SET status = 'invited'",
		"UPDATE workspace_memberships SET status = 'active'",
	] as const;

	test('the last use of a session and a token', () =>
		changed(...removed, async () => {
			await fixture.admin.unsafe(
				"UPDATE sessions SET last_active_at = now() - interval '10 minutes'",
			);
			await fixture.admin.unsafe('UPDATE api_tokens SET last_used_at = NULL');
			expect((await session()).status).toBe(403);
			expect((await bearer()).status).toBe(403);
			expect(
				await one<{ session: boolean; token: boolean }>(
					`SELECT (SELECT bool_and(last_active_at > now() - interval '1 minute') FROM sessions) AS session,
					(SELECT bool_and(last_used_at IS NOT NULL) FROM api_tokens) AS token`,
				),
			).toEqual({ session: true, token: true });
		}));

	test('an accepted one-time code and a consumed recovery code, however the request ends', async () => {
		const secret = generateTotpSecret();

		const recovery = ['recovery-one-1111', 'recovery-two-2222'];

		await fixture.admin.unsafe(
			'UPDATE users SET mfa_enabled = true, mfa_secret = $1, mfa_recovery_codes = $2',
			[
				fixture.services.mfaSecrets.protectMfaSecret(secret),
				JSON.stringify(
					recovery.map((code) => hashRecoveryCode(code, fixture.services.config.tokenPepper)),
				),
			],
		);
		const stored = () =>
			one<{ step: string | null; codes: string }>(
				'SELECT mfa_last_totp_step AS step, mfa_recovery_codes AS codes FROM users',
			);

		try {
			// Refused by the workspace after the proof was accepted.
			await changed(...removed, async () => {
				expect((await basic(generateTotp(secret))).status).toBe(403);
			});
			expect((await stored()).step).not.toBeNull();

			// A lookup after the proof fails outright.
			await withoutMemberships(async () => {
				expect((await basic(recovery[0] ?? '')).status).toBe(500);
			});
			expect(JSON.parse((await stored()).codes)).toHaveLength(1);
		} finally {
			await fixture.admin.unsafe(
				'UPDATE users SET mfa_enabled = false, mfa_secret = NULL, mfa_recovery_codes = NULL, mfa_last_totp_step = NULL',
			);
		}
	});
});

describe('a lookup that fails', () => {
	const failing = [
		{ table: 'sessions', send: session },
		{ table: 'users', send: session },
		{ table: 'api_tokens', send: bearer },
		{ table: 'users', send: bearer },
		{ table: 'workspace_memberships', send: bearer },
	];

	for (const { table, send } of failing) {
		test(`on ${table} ends the ${send.name} request in a server error`, async () => {
			const role = await runtimeRole();

			await changed(
				`REVOKE SELECT ON ${table} FROM ${role}`,
				`GRANT SELECT ON ${table} TO ${role}`,
				async () => {
					expect((await send()).status).toBe(500);
					expect(await leftOnTheConnection()).toEqual(clean);
				},
			);
			expect((await send()).status).toBe(200);
		});
	}
});

describe('the pooled connection and the identifier settings', () => {
	test('a failed lookup leaves the connection clean and usable', () =>
		withoutMemberships(async () => {
			expect((await session()).status).toBe(500);
			expect(await leftOnTheConnection()).toEqual(clean);
		}));

	test('an abandoned request leaves the connection clean and usable', async () => {
		const holder = await fixture.admin.reserve();

		const abandoned = new AbortController();

		let response: Promise<unknown>;

		try {
			await holder.unsafe('BEGIN');
			await holder.unsafe('LOCK TABLE workspace_memberships IN ACCESS EXCLUSIVE MODE');
			response = read({ cookie: fixture.cookie }, abandoned.signal).catch(() => 'aborted');
			await Bun.sleep(300);
			abandoned.abort();
		} finally {
			await holder.unsafe('ROLLBACK');
			holder.release();
		}

		await response;
		expect(await leftOnTheConnection()).toEqual(clean);
		expect((await session()).status).toBe(200);
	}, 30_000);

	test('a successful request leaves no setting behind', async () => {
		expect((await session()).status).toBe(200);
		expect(await leftOnTheConnection()).toEqual(clean);
	});

	test('each identity statement runs under the identifier of its own lookup, with no tenant', async () => {
		await session();
		const exchange = await fixture.counter.record(session);

		const { id } = await one<{ id: string }>('SELECT id FROM sessions LIMIT 1');

		let identifier: string | null | undefined;

		const read: [string, string | null | undefined][] = [];

		for (const [index, sql] of exchange.statements.entries()) {
			const bound = exchange.parameters[index] ?? [];

			if (sql.startsWith("SELECT set_config('app.bypass_identifier'")) {
				expect(sql).toContain("set_config('app.tenant_id', '', true)");
				identifier = bound[0];
			} else if (/^(BEGIN|COMMIT)/.test(sql)) {
				identifier = undefined;
			} else {
				for (const table of tables([sql])) {
					read.push([table, identifier]);
				}
			}
		}

		const user = String(fixture.userId);

		expect(Object.fromEntries(read)).toMatchObject({
			sessions: id,
			users: user,
			workspace_memberships: user,
		});
	});

	test('one connection serves 50 concurrent requests, with no hook holding it', async () => {
		onTheSamePool = () =>
			onItsOwnExecution(({ database }) => database.execute({ text: 'SELECT 1', params: [] }));
		hooks.length = 0;

		try {
			const responses = await Promise.all(
				Array.from({ length: 50 }, (_, index) => (index % 2 ? session() : bearer())),
			);

			expect(responses.map((response) => response.status)).toEqual(Array(50).fill(200));
			expect(new Set(hooks)).toEqual(new Set(['host', 'tenant']));
		} finally {
			onTheSamePool = async () => {};
		}
	}, 60_000);
});

function onItsOwnExecution(work: Parameters<PersistenceInvocation>[1]) {
	return fixture.invoke(
		{ kind: 'command', actor: { kind: 'system', policy: 'fixture.hook' } },
		work,
	);
}

test('a credential that no lookup can verify reaches the database not at all', async () => {
	const name = fixture.cookie.split('=')[0];

	const refused: Record<string, string>[] = [
		{ cookie: `${name}=forged.value` },
		{ authorization: 'Bearer header.payload.signature' },
		{ authorization: 'Bearer ' },
	];

	for (const headers of refused) {
		const exchange = await fixture.counter.record(() => read(headers));

		expect(exchange.result.status).toBe(401);
		expect(exchange.statements).toEqual([]);
	}
});

test('a transaction that fails to commit refuses the request it identified', async () => {
	await fixture.admin.unsafe("UPDATE sessions SET last_active_at = now() - interval '10 minutes'");
	await fixture.admin.unsafe(`CREATE FUNCTION refuse_touch() RETURNS trigger LANGUAGE plpgsql AS
		$$ BEGIN RAISE EXCEPTION 'refused at commit' USING ERRCODE = 'check_violation'; END $$`);
	await fixture.admin.unsafe(`CREATE CONSTRAINT TRIGGER refuse_touch AFTER UPDATE ON sessions
		DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_touch()`);

	try {
		expect((await session()).status).toBe(400);
		expect(await leftOnTheConnection()).toEqual(clean);
	} finally {
		await fixture.admin.unsafe('DROP TRIGGER refuse_touch ON sessions');
		await fixture.admin.unsafe('DROP FUNCTION refuse_touch()');
	}
});

test('a lookup that shares the transaction reaches models as any identifier scope does', () =>
	onItsOwnExecution(async ({ database, policy }) => {
		const shared = createIdentifierLookups(database, policy);

		const mode = { kind: 'identifier', identifier: '1' } as const;

		// The caller has chosen a session for its models; a lookup must not run through it.
		const failure = (work: () => Promise<unknown>) =>
			runSelectedModelSession(database, work).then(
				() => 'ran',
				(error: Error) => error.message,
			);

		const query = () => User.query().count();

		const alone = await failure(() => policy.run(database, mode, query));

		expect(alone).not.toBe('ran');
		expect(
			await failure(
				async () => await shared?.together(() => shared.policy.run(database, mode, query)),
			),
		).toBe(alone);
	}));

test('the lookups cannot be replaced on the ports that share a transaction', async () => {
	await onItsOwnExecution((ports) => {
		const lookups = fixture.services.metadata(ports);

		expect(() => Object.assign(lookups, { memberships: async () => [] })).toThrow(TypeError);
	});
});

test('a policy an application wraps sees every lookup, and may refuse it', async () => {
	let refuse = false;

	const scopes: string[] = [];

	const send = fixture.serve((ports) =>
		fixture.services.metadata({
			...ports,
			policy: {
				run: (selected, mode, work) => {
					scopes.push(mode.kind);

					if (refuse) {
						throw new Error('refused by the application');
					}

					return ports.policy.run(selected, mode, work);
				},
			},
		}),
	);

	const request = () =>
		new Request('http://app.test/notes', { headers: { cookie: fixture.cookie } });

	expect((await send(request())).status).toBe(200);
	// Session, user and memberships.
	expect(scopes).toEqual(['identifier', 'identifier', 'identifier']);

	refuse = true;
	expect((await send(request())).status).toBe(500);
});

test('ports an application builds around the lookups open a transaction for each one', async () => {
	const seen: number[] = [];

	const own: MetadataFactory = (ports) => {
		const lookups = fixture.services.metadata(ports);

		return {
			...lookups,
			// A guard of the application reads through its own ports, outside any scope.
			authenticate: async (request) => {
				seen.push((await ports.database.execute({ text: 'SELECT 1', params: [] })).length);

				return lookups.authenticate(request);
			},
		};
	};

	const send = fixture.serve(own);

	const exchange = await fixture.counter.record(() =>
		send(new Request('http://app.test/notes', { headers: { cookie: fixture.cookie } })),
	);

	expect(exchange.result.status).toBe(200);
	expect(seen).toEqual([1]);
	// Session, user, memberships and the tenant transaction each begin their own.
	expect(exchange.statements.filter((sql) => sql === 'BEGIN')).toHaveLength(4);
});
