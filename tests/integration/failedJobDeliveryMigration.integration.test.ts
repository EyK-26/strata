import { expect, test } from 'bun:test';

import migration from '../../src/db/migrations/0041_add_failed_job_delivery_key';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

test.skipIf(!process.env.MIGRATION_DATABASE_URL)(
	'delivery migration preserves legacy failures, rejects duplicate deliveries and rolls back cleanly',
	async () => {
		await withPostgresProvisioningFixture(async ({ admin }) => {
			await admin.unsafe(
				"CREATE TABLE failed_job(id INTEGER PRIMARY KEY,job_id TEXT); INSERT INTO failed_job VALUES(1,'same'),(2,'same')",
			);
			await migration.up(admin);
			await admin.unsafe(
				"INSERT INTO failed_job(id,job_id,delivery_key) VALUES (3,'same','entry')",
			);
			await expect(
				admin.unsafe("INSERT INTO failed_job(id,job_id,delivery_key) VALUES (4,'same','entry')"),
			).rejects.toThrow('duplicate key');
			await migration.down(admin);
			expect(Array.from(await admin.unsafe('SELECT * FROM failed_job ORDER BY id'))).toEqual([
				{ id: 1, job_id: 'same' },
				{ id: 2, job_id: 'same' },
				{ id: 3, job_id: 'same' },
			]);
		});
	},
);
