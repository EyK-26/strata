import { describe, expect, test } from 'bun:test';

import { createFrameworkSchemaMigration } from '../../../src/core/database/migrations/frameworkSchema';
import { createOutboxMigration } from '../../../src/core/events/outbox/migration';

type Database = Parameters<ReturnType<typeof createFrameworkSchemaMigration>['up']>[0];

async function statements(
	run: (database: Database) => Promise<unknown>,
): Promise<readonly string[]> {
	const sent: string[] = [];

	await run({
		unsafe: async (text: string) => {
			sent.push(text);

			return [];
		},
	} as never);

	return sent;
}

describe('framework schema migration', () => {
	test.each([false, true])('creates the framework tables (rls %s)', async (rls) => {
		const schema = createFrameworkSchemaMigration('0001_framework', { rls });

		const sql = (await statements((database) => schema.up(database))).join('\n');

		for (const table of ['failed_job', 'audit_log', 'strata_outbox_event']) {
			expect(sql).toContain(`CREATE TABLE ${table} (`);
		}

		expect(sql.includes('ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY')).toBe(rls);
		expect(sql.includes('ALTER TABLE strata_outbox_event ENABLE ROW LEVEL SECURITY')).toBe(rls);
	});

	test('rollback checks for history unless the database is being reset', async () => {
		const schema = createFrameworkSchemaMigration('0001_framework');

		const [guarded] = await statements((database) => schema.down(database));

		expect(guarded).toContain('RAISE EXCEPTION');
		expect(await statements((database) => schema.down(database, { operation: 'fresh' }))).toEqual([
			'DROP TABLE strata_outbox_delivery, strata_outbox_event, audit_log, failed_job',
		]);
	});

	test('the outbox alone drops its tables directly on a reset', async () => {
		const outbox = createOutboxMigration('0005_outbox');

		expect(await statements((database) => outbox.down(database, { operation: 'fresh' }))).toEqual([
			'DROP TABLE strata_outbox_delivery',
			'DROP TABLE strata_outbox_event',
		]);
	});

	test('a setting that is not a boolean is refused', () => {
		expect(() => createFrameworkSchemaMigration('0001', { rls: 'yes' } as never)).toThrow(
			'createFrameworkSchemaMigration',
		);
	});
});
