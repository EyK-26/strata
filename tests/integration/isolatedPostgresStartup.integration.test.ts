import { expect } from 'bun:test';

import { createApplication } from '@getstrata/core/runtime/application';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { postgresAdminTest } from '../helpers/infrastructure';
import {
	cleanupIsolatedPostgres,
	createIsolatedPostgres,
	createIsolatedPostgresDatabases,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
} from '../helpers/isolatedPostgres';
import { withOutboxes } from '../helpers/outboxApplication';

for (const installation of ['before', 'after'] as const) {
	postgresAdminTest(
		`real PostgreSQL databases are dropped when startup fails ${installation} provider installation`,
		async () => {
			const databases = await createIsolatedPostgresDatabases([
				'startup_receipt',
				'startup_receipt',
			]);

			const admin = new SQL({
				...postgresUrlOptions(process.env.MIGRATION_DATABASE_URL ?? ''),
				max: 1,
			});

			const failure = new Error('isolated startup failure');

			let installed = false;

			const witness = {
				name: 'fixture.installation',
				setup() {
					installed = true;
				},
			};

			const refused = {
				name: 'fixture.refusal',
				setup() {
					throw failure;
				},
			};

			const owned = [...databases.map(isolatedPostgresProvider), witness];

			const application = createApplication({
				providers: installation === 'before' ? [refused, ...owned] : [...owned, refused],
			});

			try {
				const before = await admin.unsafe<{ count: number }[]>(
					'SELECT count(*)::int AS count FROM pg_database WHERE datname IN ($1,$2)',
					databases.map((database) => database.name),
				);

				expect(before[0]?.count).toBe(2);
				await expect(startIsolatedPostgresApplication(application, databases)).rejects.toThrow(
					'isolated startup failure',
				);
				expect(Boolean(installed)).toBe(installation === 'after');
				const after = await admin.unsafe<{ count: number }[]>(
					'SELECT count(*)::int AS count FROM pg_database WHERE datname IN ($1,$2)',
					databases.map((database) => database.name),
				);

				expect(after[0]?.count).toBe(0);
			} finally {
				await application.stop();
				await cleanupIsolatedPostgres(databases);
				await admin.close();
			}
		},
	);
}

postgresAdminTest(
	'a successful native application retains its database until its owner stops',
	async () => {
		const database = await createIsolatedPostgres('startup_handoff');

		const admin = new SQL({
			...postgresUrlOptions(process.env.MIGRATION_DATABASE_URL ?? ''),
			max: 1,
		});

		const application = createApplication({ providers: [isolatedPostgresProvider(database)] });

		try {
			await startIsolatedPostgresApplication(application, [database]);
			const before = await admin.unsafe<{ name: string }[]>(
				'SELECT datname AS name FROM pg_database WHERE datname=$1',
				[database.name],
			);

			expect([...before]).toEqual([{ name: database.name }]);
			expect((await application.stop()).successful).toBe(true);
			expect(
				await admin.unsafe('SELECT datname FROM pg_database WHERE datname=$1', [database.name]),
			).toEqual([]);
		} finally {
			await application.stop();
			await cleanupIsolatedPostgres([database]);
			await admin.close();
		}
	},
);

postgresAdminTest('a failed parallel allocation drops its successful native siblings', async () => {
	const label = `allocation_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`;

	const admin = new SQL({
		...postgresUrlOptions(process.env.MIGRATION_DATABASE_URL ?? ''),
		max: 1,
	});

	try {
		await expect(createIsolatedPostgresDatabases([label, 'invalid-label', label])).rejects.toThrow(
			'must match',
		);
		const remaining = await admin.unsafe(
			'SELECT datname FROM pg_database WHERE starts_with(datname,$1)',
			[`strata_${label}_`],
		);

		expect(remaining).toEqual([]);
	} finally {
		await admin.close();
	}
});

postgresAdminTest(
	'outbox setup failure before application construction drops its owned database',
	async () => {
		const admin = new SQL({
			...postgresUrlOptions(process.env.MIGRATION_DATABASE_URL ?? ''),
			max: 1,
		});

		const prefix = `strata_b2_outbox_${process.pid}_`;

		const names = async () =>
			(
				await admin.unsafe<{ datname: string }[]>(
					'SELECT datname FROM pg_database WHERE starts_with(datname,$1) ORDER BY datname',
					[prefix],
				)
			).map((row) => row.datname);

		try {
			const before = await names();

			const primary = new Error('outbox declaration failed');

			await expect(
				withOutboxes(
					[],
					async () => {
						throw new Error('Must not run fixture work.');
					},
					{
						prepare() {
							throw primary;
						},
					},
				),
			).rejects.toBe(primary);
			expect(await names()).toEqual(before);
		} finally {
			await admin.close();
		}
	},
);
