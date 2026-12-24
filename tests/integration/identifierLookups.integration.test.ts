import { describe, expect, test } from 'bun:test';

import type { ScopedPolicy } from '@getstrata/core/contracts/persistence';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import { createIdentifierLookups } from '@getstrata/core/tenant/scopedDatabasePolicy';

import { withBoundDatabase } from '../helpers/boundTableHarness';

const url = process.env.APP_DATABASE_URL ?? '';

async function onOneConnection(
	work: (database: DatabaseSession, policy: ScopedPolicy) => Promise<void>,
) {
	await withBoundDatabase(
		{ definition: { default: 'main', connections: { main: { url, max: 1 } } } },
		(_root, invoke) =>
			invoke(work, {
				kind: 'command',
				actor: { kind: 'system', policy: 'integration.identifier-lookups' },
			}),
	);
}

function shared(database: DatabaseSession, policy: ScopedPolicy) {
	const lookups = createIdentifierLookups(database, policy);

	if (!lookups) {
		throw new Error('The framework policy was not shared.');
	}

	return lookups;
}

async function read(child: TransactionSession) {
	const [row] = await child.execute<{ identifier: string; tenant: string; backend: number }>({
		text: `SELECT current_setting('app.bypass_identifier', true) AS identifier,
      current_setting('app.tenant_id', true) AS tenant, txid_current()::text AS backend`,
		params: [],
	});

	return row;
}

const pinned = (identifier: string) => ({ kind: 'identifier', identifier }) as const;

describe('lookups that share a transaction', () => {
	test('each runs under its own identifier and no tenant, in one transaction', () =>
		onOneConnection(async (database, policy) => {
			const lookups = shared(database, policy);

			const rows = await lookups.together(async () => [
				await lookups.policy.run(database, pinned('first'), read),
				await lookups.policy.run(database, pinned(' second '), read),
			]);

			expect(rows.map((row) => [row?.identifier, row?.tenant])).toEqual([
				['first', ''],
				['second', ''],
			]);
			expect(rows[0]?.backend).toBe(rows[1]?.backend);
		}));

	test('a scope outside them, or a nested one, is the given policy’s own', () =>
		onOneConnection(async (database, policy) => {
			const lookups = shared(database, policy);

			const alone = await lookups.policy.run(database, pinned('alone'), read);

			expect(alone?.identifier).toBe('alone');

			await lookups.together(() =>
				lookups.policy.run(database, pinned('outer'), async (child) => {
					const inner = await lookups.policy.run(child, pinned('inner'), read);

					expect(inner?.identifier).toBe('inner');
					expect((await read(child))?.identifier).toBe('outer');
				}),
			);
		}));

	test('two of them cannot run at once', () =>
		onOneConnection(async (database, policy) => {
			const lookups = shared(database, policy);

			const outcomes = await lookups.together(() =>
				Promise.allSettled([
					lookups.policy.run(database, pinned('first'), read),
					lookups.policy.run(database, pinned('second'), read),
				]),
			);

			expect(outcomes.map((outcome) => outcome.status)).toEqual(['fulfilled', 'rejected']);
			expect(String((outcomes[1] as PromiseRejectedResult).reason)).toContain('one at a time');
		}));

	test('a setting that fails is the failure, and its statements do not run', () =>
		onOneConnection(async (database, policy) => {
			const lookups = shared(database, policy);

			let rows: unknown;

			const failure = await lookups
				.together(() =>
					lookups.policy.run(database, pinned('a\u0000b'), async (child) => {
						rows = await read(child);
					}),
				)
				.then(
					() => undefined,
					(error: Error) => error,
				);

			expect(rows).toBeUndefined();
			expect((failure?.cause as { errno?: string } | undefined)?.errno).toBe('22021');
			expect((await lookups.policy.run(database, pinned('next'), read))?.identifier).toBe('next');
		}));

	test('only a policy of createScopedPolicy over the same database is shared', () =>
		onOneConnection(async (database, policy) => {
			expect(createIdentifierLookups(database, { run: policy.run })).toBeUndefined();
			expect(createIdentifierLookups({ ...database }, policy)).toBeUndefined();
		}));

	test('a statement left behind by one of them is refused', () =>
		onOneConnection(async (database, policy) => {
			const lookups = shared(database, policy);

			const next = Promise.withResolvers<void>();

			let stray: Promise<unknown> = Promise.resolve();

			await lookups.together(async () => {
				await lookups.policy.run(database, pinned('first'), (child) => {
					stray = next.promise.then(() => read(child)).catch((error: unknown) => error);
				});
				await lookups.policy.run(database, pinned('second'), async () => {
					next.resolve();
					await stray;
				});
			});

			expect(await stray).toMatchObject({ code: 'APPLICATION_SCOPE_EXPIRED' });
		}));

	test('what the given policy refuses is refused among them too', () =>
		onOneConnection(async (database, policy) => {
			const lookups = shared(database, policy);

			const refused = (mode: unknown) =>
				lookups.together(() =>
					lookups.policy.run(database, mode as ReturnType<typeof pinned>, read),
				);

			await expect(refused(pinned(''))).rejects.toThrow('pins the row');
			await expect(refused({ kind: 'identifier', identifier: 0 })).rejects.toThrow('pins the row');
			await expect(refused({ kind: 'bypass', identifier: 'x' })).rejects.toThrow(
				'Invalid established database policy.',
			);
		}));
});
