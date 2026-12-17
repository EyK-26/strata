import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	createFieldEncryptionCodec,
	createFieldEncryptionKeyring,
	emailLookupForQuery,
	revealEmail,
} from '@getstrata/core/crypto/fieldEncryption';
import {
	createFieldEncryptionRotationMigration,
	type FieldEncryptionRotationOptions,
	fieldEncryptionRotationRepository,
	runFieldEncryptionRotationBatch,
} from '@getstrata/core/crypto/fieldEncryptionRotation';
import { createMfaSecretCodec, revealMfaSecret } from '@getstrata/core/crypto/mfaSecret';
import { BaseRepository } from '@getstrata/core/database/baseRepository';
import { defineRepository } from '@getstrata/core/database/definitions';
import { runWithSqlDialect } from '@getstrata/core/database/dialect';
import { Schema } from '@getstrata/core/database/schema';
import { defineTable } from '@getstrata/core/database/table';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withBoundDatabase } from '../helpers/boundRepositoryHarness';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import {
	createNativePersistenceApplication,
	sessionSql,
} from '../helpers/nativePersistenceApplication';

type Row = {
	id: number;
	email: string | null;
	lookup: string | null;
	mfa: string | null;
	deleted_at: string | null;
};

const table = defineTable<Row, 'id'>({
	name: 'rotation_accounts',
	primaryKey: 'id',
	columns: ['id', 'email', 'lookup', 'mfa', 'deleted_at'],
	softDeletes: true,
});

const rotationRepository = defineRepository({
	name: 'rotation.accounts',
	table,
	dependencies: [] as const,
	create: (binding) => new BaseRepository(binding),
});

const nonSoftRotationRepository = defineRepository({
	name: 'rotation.accounts.all',
	table: { ...table, softDeletes: false },
	dependencies: [] as const,
	create: (binding) => new BaseRepository(binding),
});

const old = Buffer.alloc(32, 11),
	next = Buffer.alloc(32, 22),
	lookup = Buffer.alloc(32, 33);

const source = createFieldEncryptionKeyring({
	activeKeyId: 'old',
	encryptionKeys: { old },
	lookupKey: Buffer.alloc(32, 44),
});

const target = createFieldEncryptionKeyring({
	activeKeyId: 'next',
	encryptionKeys: { next },
	lookupKey: lookup,
});

const failure = 'Encryption rotation batch failed; resume using its persisted checkpoint.';

async function fixture(
	run: (
		repo: BaseRepository<Row, 'id'>,
		db: ReturnType<typeof sessionSql>,
		options: FieldEncryptionRotationOptions<Row, 'id'>,
	) => Promise<void>,
) {
	await withIsolatedPostgres(async (isolated) => {
		await withBoundDatabase(
			{
				definition: {
					default: 'test',
					connections: { test: isolatedConnection(isolated) },
					repositories: [
						rotationRepository,
						nonSoftRotationRepository,
						fieldEncryptionRotationRepository,
					],
				},
			},
			async (database) => {
				const db = sessionSql(database);

				await createFieldEncryptionRotationMigration('rotation', 'pgsql').up(db);
				await Schema.run(db, 'pgsql', (schema) => {
					schema.create(table.name, (t) => {
						t.id();
						t.text('email').nullable();
						t.string('lookup', 64).nullable().unique();
						t.text('mfa').nullable();
						t.timestamp('deleted_at').nullable();
					});
				});
				const repo = database.repository(rotationRepository);

				for (let id = 1; id <= 4; id++) {
					const email = `user${id}@example.test`;

					await repo.create({
						id,
						email: source.encrypt(email, 'email'),
						lookup: source.lookup(email),
						mfa: id === 1 ? null : source.encrypt('JBSWY3DPEHPK3PXP', 'mfa'),
						deleted_at: id === 4 ? '2020-01-01T00:00:00Z' : null,
					});
				}

				const options: FieldEncryptionRotationOptions<Row, 'id'> = {
					session: database,
					tenantId: null,
					repository: rotationRepository,
					runId: 'rotate',
					scopeId: 'global',
					maintenanceMode: true,
					source,
					target,
					fields: [
						{ column: 'email', purpose: 'email', lookupColumn: 'lookup' },
						{ column: 'mfa', purpose: 'mfa' },
					],
					batchSize: 2,
				};

				await run(repo, db, options);
			},
		);
	}, 'b2_rotation');
}

test('bounded committed batches resume, preserve nulls/soft-deleted accounts and migrate lookup keys', async () => {
	await fixture(async (repo, db, options) => {
		const backup = await repo.query().withTrashed().orderBy({ column: 'id' }).get();

		expect(await runFieldEncryptionRotationBatch(options)).toEqual({
			processed: 2,
			changed: 2,
			completed: false,
		});
		expect(
			(
				await db.unsafe<{ cursor_id: string }>('SELECT cursor_id FROM strata_encryption_rotation')
			)[0]?.cursor_id,
		).toBe('2');
		expect(await runFieldEncryptionRotationBatch(options)).toEqual({
			processed: 2,
			changed: 2,
			completed: true,
		});
		expect(await runFieldEncryptionRotationBatch(options)).toEqual({
			processed: 0,
			changed: 0,
			completed: true,
		});
		for (const row of await repo.query().withTrashed().get()) {
			expect(target.decrypt(row.email ?? '', 'email')).toBe(`user${row.id}@example.test`);
			expect(row.lookup).toBe(target.lookup(`user${row.id}@example.test`));

			if (row.mfa !== null) {
				expect(target.decrypt(row.mfa, 'mfa')).toBe('JBSWY3DPEHPK3PXP');
			}

			expect(
				(
					await repo.firstOrNull(
						{ lookup: target.lookup(`user${row.id}@example.test`) },
						{ withTrashed: true },
					)
				)?.id,
			).toBe(row.id);
		}

		expect(
			await runFieldEncryptionRotationBatch({
				...options,
				runId: 'audit',
				mode: 'audit',
				source: target,
			}),
		).toEqual({ processed: 2, changed: 0, completed: false });
		expect(
			(
				await runFieldEncryptionRotationBatch({
					...options,
					runId: 'audit',
					mode: 'audit',
					source: target,
				})
			).completed,
		).toBe(true);
		// Backups still need the retained historical key; no live audit proves backup retirement.
		for (const row of backup) {
			expect(source.decrypt(row.email ?? '', 'email')).toBe(`user${row.id}@example.test`);
			expect(() => target.decrypt(row.email ?? '', 'email')).toThrow();
		}

		const names = ['KMS_ENCRYPTION_KEY', 'KMS_ENCRYPTION_KEYRING', 'FEATURE_FIELD_ENCRYPTION'];

		const previous = names.map((name) => process.env[name]);

		try {
			delete process.env.KMS_ENCRYPTION_KEY;
			process.env.FEATURE_FIELD_ENCRYPTION = 'true';
			process.env.KMS_ENCRYPTION_KEYRING = JSON.stringify({
				activeKeyId: 'next',
				encryptionKeys: { next: next.toString('hex') },
				lookupKey: lookup.toString('hex'),
				version: 2,
			});
			for (const row of await repo.query().withTrashed().get()) {
				expect(revealEmail(row.email ?? '', createFieldEncryptionCodec(process.env))).toBe(
					`user${row.id}@example.test`,
				);
				expect(row.lookup).toBe(
					emailLookupForQuery(
						`USER${row.id}@example.test`,
						createFieldEncryptionCodec(process.env),
					),
				);
				expect(revealMfaSecret(row.mfa, createMfaSecretCodec(process.env))).toBe(
					row.mfa === null ? null : 'JBSWY3DPEHPK3PXP',
				);
			}
		} finally {
			names.forEach((name, index) => {
				if (previous[index] === undefined) {
					delete process.env[name];
				} else {
					process.env[name] = previous[index];
				}
			});
		}
		// A separate maintenance run can reverse both ciphertext and lookup domains.
		const rollback = {
			...options,
			runId: 'rollback',
			source: target,
			target: source,
			batchSize: 5,
		};

		expect(await runFieldEncryptionRotationBatch(rollback)).toEqual({
			processed: 4,
			changed: 4,
			completed: true,
		});
		expect(
			await runFieldEncryptionRotationBatch({
				...rollback,
				runId: 'rollback_audit',
				mode: 'audit',
				source,
			}),
		).toEqual({ processed: 4, changed: 0, completed: true });
		for (const row of await repo.query().withTrashed().get()) {
			expect(row.email?.startsWith('enc:v2:old:')).toBe(true);
			expect(source.decrypt(row.email ?? '', 'email')).toBe(`user${row.id}@example.test`);
			expect(row.lookup).toBe(source.lookup(`user${row.id}@example.test`));
		}
	});
});
test('decrypt errors, incompatible indexes and uniqueness collisions roll back rows and checkpoint together', async () => {
	await fixture(async (repo, db, options) => {
		const before = await repo.query().withTrashed().orderBy({ column: 'id' }).get();

		await repo.updateWhere({ mfa: 'enc:v1:broken' }, { where: { id: 2 } });
		await expect(runFieldEncryptionRotationBatch(options)).rejects.toThrow(failure);
		expect(await db.unsafe('SELECT run_id FROM strata_encryption_rotation')).toEqual([]);
		expect((await repo.firstOrNull({ id: 1 }))?.email).toBe(before[0]?.email);
		await repo.updateWhere({ mfa: before[1]?.mfa }, { where: { id: 2 } });
		// A conflicting new-domain hash must not be silently merged with another account.
		await repo.updateWhere(
			{ lookup: target.lookup('user1@example.test') },
			{ where: { id: 4 }, withTrashed: true },
		);
		await expect(runFieldEncryptionRotationBatch(options)).rejects.toThrow(failure);
		expect((await repo.firstOrNull({ id: 1 }))?.email).toBe(before[0]?.email);
		await repo.updateWhere(
			{ lookup: source.lookup('user4@example.test') },
			{ where: { id: 4 }, withTrashed: true },
		);
		await runFieldEncryptionRotationBatch(options);
		await repo.updateWhere({ lookup: 'invalid-private' }, { where: { id: 3 } });
		await expect(runFieldEncryptionRotationBatch(options)).rejects.toThrow(failure);
		expect(
			(
				await db.unsafe<{ cursor_id: string }>('SELECT cursor_id FROM strata_encryption_rotation')
			)[0]?.cursor_id,
		).toBe('2');
		await repo.updateWhere({ lookup: source.lookup('user3@example.test') }, { where: { id: 3 } });
		expect((await runFieldEncryptionRotationBatch(options)).completed).toBe(true);
	});
});
test('audits fail closed on old ciphertext/lookup and checkpoint identities reject changed definitions or keys', async () => {
	await fixture(async (repo, db, options) => {
		await expect(
			runFieldEncryptionRotationBatch({
				...options,
				runId: 'audit',
				mode: 'audit',
				source: target,
			}),
		).rejects.toThrow(failure);
		await runFieldEncryptionRotationBatch(options);
		await expect(runFieldEncryptionRotationBatch({ ...options, scopeId: 'other' })).rejects.toThrow(
			failure,
		);
		const wrong = createFieldEncryptionKeyring({
			activeKeyId: 'next',
			encryptionKeys: { next: old },
			lookupKey: lookup,
		});

		await expect(runFieldEncryptionRotationBatch({ ...options, target: wrong })).rejects.toThrow(
			failure,
		);
		const wrongLookup = createFieldEncryptionKeyring({
			activeKeyId: 'next',
			encryptionKeys: { next },
			lookupKey: old,
		});

		await expect(
			runFieldEncryptionRotationBatch({ ...options, target: wrongLookup }),
		).rejects.toThrow(failure);
		await repo.updateWhere({ lookup: source.lookup('user1@example.test') }, { where: { id: 1 } });
		await expect(
			runFieldEncryptionRotationBatch({
				...options,
				runId: 'audit',
				mode: 'audit',
				source: target,
			}),
		).rejects.toThrow(failure);
		// PostgreSQL boolean columns reject non-boolean completion states; test corrupt cursors.
		await db.unsafe("UPDATE strata_encryption_rotation SET cursor_id='007',completed=FALSE");
		await expect(runFieldEncryptionRotationBatch(options)).rejects.toThrow(failure);
		await db.unsafe("UPDATE strata_encryption_rotation SET cursor_id='-1',completed=FALSE");
		await expect(runFieldEncryptionRotationBatch(options)).rejects.toThrow(failure);
	});
});

test('audit rejects a historical ciphertext or lookup without advancing its checkpoint', async () => {
	await fixture(async (repo, db, options) => {
		const audit = { ...options, runId: 'historical_audit', mode: 'audit' as const };

		await expect(runFieldEncryptionRotationBatch(audit)).rejects.toThrow(failure);
		expect(await db.unsafe('SELECT run_id FROM strata_encryption_rotation')).toEqual([]);

		await runFieldEncryptionRotationBatch(options);
		await runFieldEncryptionRotationBatch(options);
		await repo.updateWhere({ lookup: source.lookup('user1@example.test') }, { where: { id: 1 } });
		await expect(runFieldEncryptionRotationBatch(audit)).rejects.toThrow(failure);
		expect(
			await db.unsafe('SELECT run_id FROM strata_encryption_rotation WHERE run_id = $1', [
				'historical_audit',
			]),
		).toEqual([]);
		expect((await repo.query({ id: 1 }).first())?.lookup).toBe(source.lookup('user1@example.test'));
	});
});

test('rotation preserves a null encrypted field and its paired lookup', async () => {
	await fixture(async (repo, _db, options) => {
		await repo.updateWhere({ email: null, lookup: null }, { where: { id: 1 } });
		expect(await runFieldEncryptionRotationBatch(options)).toEqual({
			processed: 2,
			changed: 1,
			completed: false,
		});
		expect(await repo.query({ id: 1 }).first()).toMatchObject({ email: null, lookup: null });
	});
});

test('cancellation and compare-and-swap failures never advance a durable checkpoint', async () => {
	await fixture(async (repo, db, options) => {
		const controller = new AbortController();

		controller.abort();
		await expect(
			runFieldEncryptionRotationBatch({ ...options, signal: controller.signal }),
		).rejects.toThrow(failure);
		const execute = BaseRepository.prototype.updateWhere;

		for (const phase of ['claim', 'record', 'finish', 'stored']) {
			const spy = spyOn(BaseRepository.prototype, 'updateWhere').mockImplementation(async function (
				this: BaseRepository<object, never>,
				changes,
				query,
			) {
				const name = this.getTable().name;

				if (phase === 'stored' && name === table.name) {
					return execute.call(this, { ...changes, email: 'truncated' }, query);
				}

				if (
					(phase === 'claim' &&
						name === 'strata_encryption_rotation' &&
						'claim_token' in changes) ||
					(phase === 'record' && name === table.name) ||
					(phase === 'finish' && name === 'strata_encryption_rotation' && 'completed' in changes)
				) {
					return 0;
				}

				return execute.call(this, changes, query);
			});

			try {
				await expect(runFieldEncryptionRotationBatch(options)).rejects.toThrow(failure);
			} finally {
				spy.mockRestore();
			}
			expect(await db.unsafe('SELECT run_id FROM strata_encryption_rotation')).toEqual([]);
			expect((await repo.firstOrNull({ id: 1 }))?.email?.startsWith('enc:v2:old:')).toBe(true);
		}

		const cancel = new AbortController();

		const spy = spyOn(BaseRepository.prototype, 'updateWhere').mockImplementation(async function (
			this: BaseRepository<object, never>,
			changes,
			query,
		) {
			const result = await execute.call(this, changes, query);

			if (this.getTable().name === table.name) {
				cancel.abort();
			}

			return result;
		});

		try {
			await expect(
				runFieldEncryptionRotationBatch({ ...options, signal: cancel.signal }),
			).rejects.toThrow(failure);
		} finally {
			spy.mockRestore();
		}
		expect(await db.unsafe('SELECT run_id FROM strata_encryption_rotation')).toEqual([]);
	});
});
test('option, schema, plaintext and identity validation fails closed', async () => {
	await fixture(async (repo, db, options) => {
		for (const invalid of [
			{ maintenanceMode: false },
			{ runId: '' },
			{ scopeId: 'bad:scope' },
			{ batchSize: 0 },
			{ mode: 'wrong' },
			{ fields: [] },
			{ fields: Array.from({ length: 17 }, () => ({ column: 'email', purpose: 'email' })) },
			{ fields: [{ column: 'id', purpose: 'email' }] },
			{ fields: [{ column: 'unknown', purpose: 'email' }] },
			{ fields: [{ column: 'email', purpose: 'bad:purpose' }] },
			{ fields: [{ column: 'email', purpose: 'mfa', lookupColumn: 'lookup' }] },
			{
				fields: [
					{ column: 'email', purpose: 'email' },
					{ column: 'email', purpose: 'email' },
				],
			},
		]) {
			await expect(
				runFieldEncryptionRotationBatch({
					...options,
					...invalid,
				} as FieldEncryptionRotationOptions<Row, 'id'>),
			).rejects.toThrow('Invalid encryption rotation');
		}

		const unbound = defineRepository({
			name: 'rotation.unregistered',
			table,
			dependencies: [] as const,
			create: (binding) => new BaseRepository(binding),
		});

		await expect(
			runFieldEncryptionRotationBatch({ ...options, repository: unbound }),
		).rejects.toThrow(failure);
		await expect(
			createFieldEncryptionRotationMigration('fixture', 'pgsql').down(db),
		).rejects.toThrow('administrative archival');
		for (const mutation of [{ email: 'plaintext' }, { email: 12 }, { email: null }]) {
			await repo.updateWhere(mutation as Partial<Row>, { where: { id: 1 } });
			await expect(runFieldEncryptionRotationBatch(options)).rejects.toThrow(failure);
		}
	});
});

test('Schema string primary keys reject null and generated integer keys keep auto increment', async () => {
	await fixture(async (repo, db, options) => {
		await expect(
			db.unsafe(
				"INSERT INTO strata_encryption_rotation(run_id,definition_hash,probe,lookup_probe,claim_token,completed) VALUES(NULL,'x','x','x','x',FALSE)",
			),
		).rejects.toThrow();
		await options.session
			.repository(nonSoftRotationRepository)
			.query({ id: { gt: 0 } })
			.delete();
		expect(await runFieldEncryptionRotationBatch(options)).toEqual({
			processed: 0,
			changed: 0,
			completed: true,
		});
		await repo.create({ id: -1, email: null, lookup: null, mfa: null, deleted_at: null });
		await expect(
			runFieldEncryptionRotationBatch({ ...options, runId: 'negative' }),
		).rejects.toThrow(failure);
	});
});

test('restricted-role Postgres RLS batches serialize, bind tenant checkpoints and roll back outer failures', async () => {
	const url = process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL;

	const admin = process.env.MIGRATION_DATABASE_URL;

	if (!url || !admin) {
		throw new Error('RLS qualification fixture required');
	}

	const { SQL } = await import('bun');

	const owner = new SQL(postgresUrlOptions(admin));

	const schema = `rotate_${crypto.randomUUID().replaceAll('-', '')}`;

	let native: Awaited<ReturnType<typeof createNativePersistenceApplication>> | undefined;

	try {
		await owner.unsafe(`CREATE SCHEMA ${schema}; GRANT USAGE ON SCHEMA ${schema} TO strata_app`);
		await owner.begin(async (tx) => {
			await tx.unsafe(`SET LOCAL search_path TO ${schema}`);
			const { RLS_HELPER_SQL } = await import('@getstrata/core/tenant/enableTenantRls');

			await tx.unsafe(RLS_HELPER_SQL);
			await createFieldEncryptionRotationMigration('rotation', 'pgsql', { rls: true }).up(
				tx as unknown as import('../../src/core/database/connectionContracts').DatabaseConnection,
			);
			await tx.unsafe(
				`CREATE TABLE rotation_accounts(id INTEGER NOT NULL,tenant_id INTEGER NOT NULL,email TEXT,lookup TEXT,mfa TEXT,deleted_at TIMESTAMPTZ,PRIMARY KEY(id,tenant_id),UNIQUE(tenant_id,lookup)); ALTER TABLE rotation_accounts ENABLE ROW LEVEL SECURITY; ALTER TABLE rotation_accounts FORCE ROW LEVEL SECURITY; CREATE POLICY scope ON rotation_accounts USING(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::integer) WITH CHECK(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::integer);GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA ${schema} TO strata_app`,
			);
			for (const tenant of [1, 2]) {
				for (let id = 1; id <= 4; id++) {
					const email = `t${tenant}-${id}@example.test`;

					await tx.unsafe('INSERT INTO rotation_accounts VALUES($1,$2,$3,$4,$5,NULL)', [
						id,
						tenant,
						source.encrypt(email, 'email'),
						source.lookup(email),
						source.encrypt('secret', 'mfa'),
					]);
				}
			}
		});
		native = await createNativePersistenceApplication({
			default: 'test',
			connections: { test: { driver: 'pgsql', url, max: 3 } },
			repositories: [rotationRepository, fieldEncryptionRotationRepository],
		});
		const [role] = await native.run((database) =>
			database.execute<{ rolsuper: boolean; rolbypassrls: boolean }>({
				text: 'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
				params: [],
			}),
		);

		if (!role) {
			throw new Error('Restricted runtime role not found.');
		}

		expect(role.rolsuper || role.rolbypassrls).toBe(false);
		const base: Omit<
			FieldEncryptionRotationOptions<Row, 'id'>,
			'session' | 'tenantId' | 'repository'
		> = {
			runId: 'tenant1',
			scopeId: 'scoped',
			maintenanceMode: true,
			source,
			target,
			fields: [
				{ column: 'email', purpose: 'email', lookupColumn: 'lookup' },
				{ column: 'mfa', purpose: 'mfa' },
			],
			batchSize: 2,
		};

		const scope = <T>(
			tenant: number,
			run: (
				options: FieldEncryptionRotationOptions<Row, 'id'>,
				repo: BaseRepository<Row, 'id'>,
			) => Promise<T>,
		) => {
			if (!native) {
				throw Error('Native application unavailable.');
			}

			return native.tenant(tenant, async (transaction) => {
				await transaction.execute({ text: `SET LOCAL search_path TO ${schema}`, params: [] });

				return run(
					{ ...base, session: transaction, tenantId: tenant, repository: rotationRepository },
					transaction.repository(rotationRepository),
				);
			});
		};

		await expect(
			scope(1, async (options, _repo) => {
				await runFieldEncryptionRotationBatch(options);
				throw new Error('outer failure');
			}),
		).rejects.toThrow('outer failure');
		const [checkpoint] = await owner.unsafe(
			`SELECT count(*)::integer AS n FROM ${schema}.strata_encryption_rotation`,
		);

		expect(checkpoint.n).toBe(0);
		const results = await Promise.all([
			scope(1, (options, _repo) => runFieldEncryptionRotationBatch(options)),
			scope(1, (options, _repo) => runFieldEncryptionRotationBatch(options)),
		]);

		expect(results.reduce((sum, row) => sum + row.changed, 0)).toBe(4);
		expect(results.some((row) => row.completed)).toBe(true);
		await scope(2, async (options, repo) => {
			expect((await repo.firstOrNull({ id: 1 }))?.email?.startsWith('enc:v2:old:')).toBe(true);
			await expect(runFieldEncryptionRotationBatch(options)).rejects.toThrow(failure);
		});
		await scope(1, async (_options, repo) => {
			for (const row of await repo.query().withTrashed().get()) {
				expect(target.decrypt(row.email ?? '', 'email')).toBe(`t1-${row.id}@example.test`);
			}
		});
	} finally {
		await native?.close();
		await owner.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		await owner.close();
	}
});

test('Postgres published entrypoints resume and serialize maintenance batches across three processes', async () => {
	return runWithSqlDialect('pgsql', async () => {
		const admin = process.env.MIGRATION_DATABASE_URL;

		if (!admin) {
			throw new Error('Postgres qualification fixture required');
		}

		const { SQL } = await import('bun');

		const { resolve } = await import('node:path');

		const root = new SQL(postgresUrlOptions(admin));

		const consumerDirectory = await mkdtemp(join(tmpdir(), 'rotation-published-consumer-'));

		const consumerTsconfig = join(consumerDirectory, 'tsconfig.json');

		await writeFile(consumerTsconfig, JSON.stringify({ compilerOptions: {} }));
		const database = `rotate_${crypto.randomUUID().replaceAll('-', '')}`;

		const url = new URL(admin);

		url.pathname = `/${database}`;
		let db: InstanceType<typeof SQL> | undefined;

		try {
			await root.unsafe(`CREATE DATABASE ${database}`);
			db = new SQL(postgresUrlOptions(url.toString()));
			await createFieldEncryptionRotationMigration('rotation', 'pgsql').up(db);
			await Schema.run(db, 'pgsql', (schema) => {
				schema.create(table.name, (t) => {
					t.id();
					t.text('email').nullable();
					t.string('lookup', 64).nullable().unique();
					t.text('mfa').nullable();
					t.text('deleted_at').nullable();
				});
			});
			await withBoundDatabase(
				{
					definition: {
						default: 'test',
						connections: { test: { driver: 'pgsql', url: url.toString() } },
						repositories: [rotationRepository, fieldEncryptionRotationRepository],
					},
				},
				async (selected) => {
					const repo = selected.repository(rotationRepository);

					for (let id = 1; id <= 4; id++) {
						const email = `user${id}@example.test`;

						await repo.create({
							id,
							email: source.encrypt(email, 'email'),
							lookup: source.lookup(email),
							mfa: null,
							deleted_at: null,
						});
					}

					const options: FieldEncryptionRotationOptions<Row, 'id'> = {
						session: selected,
						tenantId: null,
						repository: rotationRepository,
						runId: 'pgsql',
						scopeId: 'global',
						maintenanceMode: true,
						source,
						target,
						fields: [{ column: 'email', purpose: 'email', lookupColumn: 'lookup' }],
						batchSize: 1,
					};

					expect((await runFieldEncryptionRotationBatch(options)).changed).toBe(1);
					// A runner that loses the checkpoint claim fails closed and reruns from the
					// persisted checkpoint; every successful batch must still advance it exactly once.
					const program = `import{BaseRepository,defineTable,defineRepository,runFieldEncryptionRotationBatch}from ${JSON.stringify(resolve('packages/strata-core/dist/index.js'))};import{createApplication}from ${JSON.stringify(resolve('packages/strata-core/dist/entries/runtime/application.js'))};import{createDatabaseBindings}from ${JSON.stringify(resolve('packages/strata-core/dist/entries/database/bindings.js'))};import{DATABASE_SESSION_TOKEN}from ${JSON.stringify(resolve('packages/strata-core/dist/entries/database/tokens.js'))};import{runFieldEncryptionRotationBatch as shared,fieldEncryptionRotationRepository}from ${JSON.stringify(resolve('packages/strata-core/dist/entries/crypto/fieldEncryptionRotation.js'))};import{createFieldEncryptionKeyring}from ${JSON.stringify(resolve('packages/strata-core/dist/entries/crypto/fieldEncryption.js'))};if(shared!==runFieldEncryptionRotationBatch)throw Error('Entry identity mismatch');const repository=defineRepository({name:'rotation.accounts',table:defineTable({name:'rotation_accounts',primaryKey:'id',columns:['id','email','lookup','mfa','deleted_at'],softDeletes:true}),dependencies:[],create:binding=>new BaseRepository(binding)});const app=createApplication({providers:[],services:createDatabaseBindings({default:'main',connections:{main:{driver:'pgsql',url:process.env.ROTATION_DATABASE_URL}},repositories:[repository,fieldEncryptionRotationRepository]})});await app.start();const source=createFieldEncryptionKeyring({activeKeyId:'old',encryptionKeys:{old:Buffer.alloc(32,11)},lookupKey:Buffer.alloc(32,44)});const target=createFieldEncryptionKeyring({activeKeyId:'next',encryptionKeys:{next:Buffer.alloc(32,22)},lookupKey:Buffer.alloc(32,33)});try{for(let attempt=1;;attempt++){try{console.log(JSON.stringify(await app.run(scope=>shared({session:scope.resolve(DATABASE_SESSION_TOKEN),tenantId:null,repository,runId:'pgsql',scopeId:'global',maintenanceMode:true,source,target,fields:[{column:'email',purpose:'email',lookupColumn:'lookup'}],batchSize:1}))));break;}catch(error){if(attempt>=10||!String(error?.message).includes('resume using its persisted checkpoint'))throw error;}}}finally{const result=await app.stop();if(!result.successful)throw Error('Application did not stop cleanly');}`;

					const actors = await Promise.all(
						Array.from({ length: 3 }, async () => {
							const actor = Bun.spawn(
								[
									process.execPath,
									'--no-env-file',
									'--config=/dev/null',
									`--tsconfig-override=${consumerTsconfig}`,
									'-e',
									program,
								],
								{
									cwd: consumerDirectory,
									env: { PATH: process.env.PATH, ROTATION_DATABASE_URL: url.toString() },
									stdout: 'pipe',
									stderr: 'pipe',
								},
							);

							const [body, errors, exit] = await Promise.all([
								new Response(actor.stdout).text(),
								new Response(actor.stderr).text(),
								actor.exited,
							]);

							return { body, errors, exit };
						}),
					);

					const results = actors.map(({ body, errors, exit }) => {
						expect(exit, errors).toBe(0);

						return JSON.parse(body);
					});

					expect(results.reduce((sum, row) => sum + row.changed, 0)).toBe(3);
					expect(results.filter((row) => row.completed).length).toBe(1);
					const audit = await runFieldEncryptionRotationBatch({
						...options,
						runId: 'pgsql_audit',
						mode: 'audit',
						batchSize: 5,
					});

					expect(audit).toEqual({ processed: 4, changed: 0, completed: true });
				},
			);
		} finally {
			await db?.close();
			await root.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
			await root.close();
			await rm(consumerDirectory, { recursive: true, force: true });
		}
	});
});

test('explicit development fresh reset drops populated checkpoints while rollback remains protected', () =>
	withIsolatedPostgres(
		(isolated) =>
			runWithSqlDialect('pgsql', async () => {
				const { freshDatabase, migrateDatabase, rollbackDatabase } =
					await import('@getstrata/core/database/migrations/runner');

				const db = new SQL({ ...postgresUrlOptions(isolated.url), max: 1 });

				const migration = createFieldEncryptionRotationMigration('rotation', 'pgsql');

				const count = async () =>
					(
						await db.unsafe<{ n: number }[]>(
							'SELECT COUNT(*)::int AS n FROM strata_encryption_rotation',
						)
					)[0]?.n;

				try {
					await migrateDatabase(db, [migration]);
					await db.unsafe(
						'INSERT INTO strata_encryption_rotation (run_id,definition_hash,probe,lookup_probe,claim_token,completed) VALUES ($1,$2,$3,$4,$5,$6)',
						['fixture', 'hash', 'probe', 'lookup', 'claim', false],
					);
					await expect(rollbackDatabase(db, [migration])).rejects.toThrow(
						'administrative archival',
					);
					await expect(freshDatabase(db, [migration])).rejects.toThrow('administrative archival');
					expect(await count()).toBe(1);
					await freshDatabase(db, [migration], { destructive: true });
					expect(await count()).toBe(0);
					await freshDatabase(db, [migration], { destructive: true });
				} finally {
					await db.close();
				}
			}),
		'b2_rotation_fresh',
	));

test('Postgres encryption-key rotation preserves account lookups and MFA', async () => {
	await fixture(async (repo, _db, options) => {
		const lookupKey = Buffer.alloc(32, 44);

		const rotated = createFieldEncryptionKeyring({
			activeKeyId: 'next',
			encryptionKeys: { old, next },
			lookupKey,
		});

		const before = await repo.query().withTrashed().orderBy({ column: 'id' }).get();

		const result = await runFieldEncryptionRotationBatch({
			...options,
			runId: 'pinned_lookup',
			target: rotated,
			batchSize: 5,
		});

		expect(result).toEqual({ processed: 4, changed: 4, completed: true });
		const after = await repo.query().withTrashed().orderBy({ column: 'id' }).get();

		expect(after.map((row) => row.lookup)).toEqual(before.map((row) => row.lookup));
		for (const row of after) {
			const email = `user${row.id}@example.test`;

			expect(row.email?.startsWith('enc:v2:next:')).toBe(true);
			expect(rotated.decrypt(row.email ?? '', 'email')).toBe(email);
			expect(
				(await repo.firstOrNull({ lookup: source.lookup(email) }, { withTrashed: true }))?.id,
			).toBe(row.id);

			if (row.mfa) {
				expect(rotated.decrypt(row.mfa, 'mfa')).toBe('JBSWY3DPEHPK3PXP');
			}
		}

		// Retaining the old key permits unchanged rows/backups to be read after switching writers.
		for (const row of before) {
			expect(rotated.decrypt(row.email ?? '', 'email')).toBe(`user${row.id}@example.test`);
		}
	});
});

test('PostgreSQL checkpoint completion is BOOLEAN NOT NULL with a native false default', () =>
	withIsolatedPostgres(async (fixture) => {
		const database = new SQL(postgresUrlOptions(fixture.url));

		try {
			await createFieldEncryptionRotationMigration('boolean-contract', 'pgsql').up(database);
			const [column] = await database.unsafe(
				"SELECT a.atttypid::regtype::text AS type,a.attnotnull AS required FROM pg_attribute a WHERE a.attrelid='strata_encryption_rotation'::regclass AND a.attname='completed'",
			);

			expect(column).toEqual({ type: 'boolean', required: true });
			const [initial] = await database.unsafe(
				"INSERT INTO strata_encryption_rotation(run_id,definition_hash,probe,lookup_probe,claim_token) VALUES('primitive','hash','probe','lookup','claim') RETURNING completed",
			);

			expect(initial).toEqual({ completed: false });
			expect(typeof initial.completed).toBe('boolean');
			await expect(
				database.unsafe(
					"UPDATE strata_encryption_rotation SET completed=NULL WHERE run_id='primitive'",
				),
			).rejects.toMatchObject({ errno: '23502' });
			const [finished] = await database.unsafe(
				"UPDATE strata_encryption_rotation SET completed=TRUE WHERE run_id='primitive' RETURNING completed",
			);

			expect(finished).toEqual({ completed: true });
			expect(typeof finished.completed).toBe('boolean');
		} finally {
			await database.close();
		}
	}, 'rotation_boolean'));

test('plaintext values are encrypted only for a field that opts in, and audits still refuse plaintext', async () => {
	await fixture(async (repo, _db, options) => {
		// Rows written before email encryption was turned on: no lookup, the normalized address,
		// or an address in another case that the codec normalizes.
		await repo.updateWhere({ email: 'user1@example.test', lookup: null }, { where: { id: 1 } });
		await repo.updateWhere(
			{ email: 'User2@Example.test', lookup: 'user2@example.test' },
			{ where: { id: 2 } },
		);
		const strict = options.fields.map((field) => ({ ...field }));

		await expect(runFieldEncryptionRotationBatch(options)).rejects.toThrow(
			`${failure} Reason: Unencrypted field.`,
		);
		const encrypt = {
			...options,
			runId: 'encrypt_plaintext',
			fields: strict.map((field) =>
				field.column === 'email' ? { ...field, plaintext: 'encrypt' as const } : field,
			),
		};

		await expect(
			runFieldEncryptionRotationBatch({
				...encrypt,
				runId: 'plaintext_audit',
				mode: 'audit',
				source: target,
			}),
		).rejects.toThrow(`${failure} Reason: Unencrypted field.`);
		while (!(await runFieldEncryptionRotationBatch(encrypt)).completed) {
			// Each committed batch advances the checkpoint.
		}

		for (const row of await repo.query().withTrashed().get()) {
			expect(row.email?.startsWith('enc:v2:next:')).toBe(true);
			expect(target.decrypt(row.email ?? '', 'email')).toBe(`user${row.id}@example.test`);
			expect(row.lookup).toBe(target.lookup(`user${row.id}@example.test`));
		}

		expect(
			(
				await runFieldEncryptionRotationBatch({
					...encrypt,
					runId: 'encrypted_audit',
					mode: 'audit',
					source: target,
					batchSize: 10,
				})
			).completed,
		).toBe(true);
	});
});

test('a plaintext row with a foreign lookup or an unknown plaintext policy is refused', async () => {
	await fixture(async (repo, db, options) => {
		await repo.updateWhere({ email: 'user1@example.test', lookup: 'other' }, { where: { id: 1 } });
		const fields = options.fields.map((field) =>
			field.column === 'email' ? { ...field, plaintext: 'encrypt' as const } : field,
		);

		await expect(runFieldEncryptionRotationBatch({ ...options, fields })).rejects.toThrow(
			`${failure} Reason: Incompatible lookup.`,
		);
		expect(await db.unsafe('SELECT run_id FROM strata_encryption_rotation')).toEqual([]);
		expect((await repo.firstOrNull({ id: 1 }))?.email).toBe('user1@example.test');
		await expect(
			runFieldEncryptionRotationBatch({
				...options,
				fields: [{ column: 'email', purpose: 'email', plaintext: 'keep' as 'encrypt' }],
			}),
		).rejects.toThrow('Invalid encryption rotation fields.');
		// Opting in to plaintext covers text values only, never another column type.
		await expect(
			runFieldEncryptionRotationBatch({
				...options,
				runId: 'non_text',
				batchSize: 4,
				fields: [{ column: 'deleted_at', purpose: 'mfa', plaintext: 'encrypt' }],
			}),
		).rejects.toThrow(`${failure} Reason: Unencrypted field.`);
	});
});

test('a failed batch keeps the underlying error as its cause', async () => {
	await fixture(async (_repo, _db, options) => {
		const unregistered = defineRepository({
			name: 'rotation.unregistered',
			table,
			dependencies: [] as const,
			create: (binding) => new BaseRepository(binding),
		});

		const failed = await runFieldEncryptionRotationBatch({
			...options,
			repository: unregistered,
		}).catch((error: unknown) => error);

		expect(failed).toBeInstanceOf(Error);
		expect((failed as Error).message).toBe(failure);
		expect(String((failed as Error).cause)).toContain('not registered');
	});
});
