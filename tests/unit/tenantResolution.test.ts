import { describe, expect, mock, test } from 'bun:test';

import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import type { PersistenceInvocation, SelectedSession } from '@getstrata/core/contracts/persistence';
import { resourceService } from '@getstrata/core/contracts/services';
import type { ServiceToken } from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import type { RawPool } from '@getstrata/core/database/driverPorts';
import {
	createRawPostgresPoolFromNative,
	type PostgresNativeReserved,
} from '@getstrata/core/database/rawPostgres';
import { errorResponse } from '@getstrata/core/http/response';
import { createApplication } from '@getstrata/core/runtime/application';
import { SQL } from 'bun';

import { createPrivilegedTenantResolver } from '../../src/bootstrap/tenantResolution';
import { postgresDialect } from '../../src/core/database/sqlDialects';
import { bounded, deferred, pending, rejected } from '../fixtures/applicationOwnershipSupport';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

const transaction = { name: 'tx' } as unknown as SelectedSession;

function fixture() {
	const calls: { envelope: unknown; via: string; mode?: unknown }[] = [];

	const invoke = (async (envelope, work) =>
		work({
			database: {
				transaction: (callback: (selected: SelectedSession) => unknown) => {
					calls.push({ envelope, via: 'transaction' });

					return callback(transaction);
				},
			},
			policy: {
				run: (
					_database: unknown,
					mode: unknown,
					callback: (selected: SelectedSession) => unknown,
				) => {
					calls.push({ envelope, via: 'policy', mode });

					return callback(transaction);
				},
			},
		} as never)) as PersistenceInvocation;

	const seen: { selected: SelectedSession; id: number }[] = [];

	const resolve = async (selected: SelectedSession, id: number) => {
		seen.push({ selected, id });

		return id === 4 ? { id, slug: 'four' } : null;
	};

	return { calls, invoke, resolve, seen };
}

const envelope = { kind: 'command', actor: { kind: 'system', policy: 'tenant.resolve' } };

describe('createPrivilegedTenantResolver', () => {
	test('reads through the supplied invocation in plain transactions without bypass policy', async () => {
		const { calls, invoke, resolve, seen } = fixture();

		const lookup = createPrivilegedTenantResolver(invoke, resolve);

		expect(await lookup(4)).toEqual({ id: 4, slug: 'four' });
		expect(await lookup(5)).toBeNull();
		expect(calls).toEqual([
			{ envelope, via: 'transaction' },
			{ envelope, via: 'transaction' },
		]);
		expect(seen).toEqual([
			{ selected: transaction, id: 4 },
			{ selected: transaction, id: 5 },
		]);
	});

	test('the built-in tenant read uses one operations statement and checks active status', async () => {
		const calls: unknown[] = [];

		const failure = new Error('connection lost');

		const invoke: PersistenceInvocation = async (input, work) => {
			expect<unknown>(input).toEqual(envelope);

			return work({
				database: {
					dialect: postgresDialect,
					async execute(statement: { params: number[] }) {
						calls.push(statement);

						if (statement.params[0] === 6) {
							throw failure;
						}

						return statement.params[0] === 4 ? [{ id: 4, slug: 'four' }] : [];
					},
					transaction: () => {
						throw new Error('redundant transaction');
					},
				},
			} as never);
		};

		const read = createPrivilegedTenantResolver(invoke, { activeOnly: true });

		expect(await read(4)).toEqual({ id: 4, slug: 'four' });
		expect(await read(5)).toBeNull();
		await expect(read(6)).rejects.toBe(failure);
		const query = 'SELECT "id", "slug" FROM "tenant" WHERE "id" = $1';

		expect(calls).toEqual(
			[4, 5, 6].map((id) => ({ text: `${query} AND "status" = 'active'`, params: [id] })),
		);
		await createPrivilegedTenantResolver(invoke, { activeOnly: false })(4);
		expect(calls[3]).toEqual({ text: query, params: [4] });
	});

	test('built-in lookup returns HTTP 503 for a lost operations connection and drains cancelled checkout', async () => {
		const services = createDatabaseBindings({
			default: 'ops',
			connections: { ops: UNOPENED_POSTGRES },
		});

		const resource = services.find((entry) => entry.kind === 'resource');

		if (resource?.kind !== 'resource') {
			throw new Error('Missing fixture pool');
		}

		const failure = new SQL.PostgresError('private operations host', {
			code: 'ERR_POSTGRES_CONNECTION_CLOSED',
		});

		const started = deferred<AbortSignal | undefined>();

		const late = deferred<PostgresNativeReserved>();

		const disposed = mock(() => {});

		const pool = createRawPostgresPoolFromNative({
			reserve: mock((options?: { signal?: AbortSignal }) => {
				started.resolve(options?.signal);

				return late.promise;
			}).mockRejectedValueOnce(failure),
			unsafe() {
				throw new Error('Unexpected unreserved SQL');
			},
			close() {},
		});

		const app = createApplication({
			providers: [],
			services,
			overrides: [
				resourceService(resource.token as ServiceToken<RawPool>, {
					lifetime: 'application',
					dependencies: resource.dependencies,
					create: () => ({
						name: 'operations',
						open: () => ({ ok: true as const, value: pool }),
						close: () => pool.close(),
					}),
				}),
			],
		});

		await app.start();
		const cancel = new AbortController();

		const invoke = createPersistenceInvocation(app, 'ops');

		const fromRequest: PersistenceInvocation = (input, work) =>
			invoke({ ...input, signal: cancel.signal }, work);

		const read = createPrivilegedTenantResolver(fromRequest, { activeOnly: true });

		const reservation: PostgresNativeReserved = {
			unsafe() {
				throw new Error('Cancelled lookup ran SQL');
			},
			release: disposed,
			close: disposed,
		};

		try {
			const response = errorResponse(await rejected(read(4)), undefined, false);

			expect(response.status).toBe(503);
			expect(await response.json()).toEqual({ error: 'Database is temporarily unavailable.' });

			const interrupted = rejected(read(4));

			const native = await bounded(started.promise);

			cancel.abort();
			await interrupted;
			expect(native?.aborted).toBe(true);
			const stopping = app.stop();

			await pending(stopping);
			late.resolve(reservation);
			expect((await bounded(stopping)).successful).toBe(true);
			expect(disposed).toHaveBeenCalledTimes(1);
			expect(app.state.retainedResources).toEqual([]);
		} finally {
			late.resolve(reservation);
			await app.stop();
		}
	});

	test('propagates operations failures without retrying through another authority', async () => {
		const { calls, invoke, resolve } = fixture();

		const failure = new Error('operations unavailable');

		const unavailable: PersistenceInvocation = async () => {
			throw failure;
		};

		await expect(createPrivilegedTenantResolver(unavailable, resolve)(4)).rejects.toBe(failure);
		expect(calls).toEqual([]);
		expect(await createPrivilegedTenantResolver(invoke, resolve)(4)).toEqual({
			id: 4,
			slug: 'four',
		});
		expect(calls.map((call) => call.via)).toEqual(['transaction']);
	});
});
