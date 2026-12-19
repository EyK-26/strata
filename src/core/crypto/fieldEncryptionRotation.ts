import { createHash, randomUUID } from 'node:crypto';

import { defineRepository, type RepositoryDefinition } from '@getstrata/core/database/definitions';

import { BaseRepository } from '#strata-orm-runtime';

import { migrationFactoryOptions } from '../database/migrations/factoryOptions';
import { guardMigrationRollback } from '../database/migrations/rollbackGuard';
import type { Migration } from '../database/migrations/types';
import { op } from '../database/queryExpression.ts';
import { Schema } from '../database/schema';
import type { DatabaseSession, TransactionSession } from '../database/session';
import { defineTable } from '../database/table';
import type { QueryWhere, UpdateValues } from '../database/types';
import { enableTenantRlsSql } from '../tenant/enableTenantRls';

import { type FieldEncryptionKeyring, normalizeEmail } from './fieldEncryption';

type RotationCheckpoint = {
	run_id: string;
	tenant_id: number | null;
	definition_hash: string;
	probe: string;
	lookup_probe: string;
	cursor_id: string | null;
	claim_token: string;
	completed: boolean;
};

const checkpointTable = defineTable<RotationCheckpoint, 'run_id'>({
	name: 'strata_encryption_rotation',
	primaryKey: 'run_id',
	columns: [
		'run_id',
		'tenant_id',
		'definition_hash',
		'probe',
		'lookup_probe',
		'cursor_id',
		'claim_token',
		'completed',
	],
});

const fieldEncryptionRotationRepository = defineRepository({
	name: 'core.fieldEncryptionRotation',
	table: checkpointTable,
	dependencies: [] as const,
	create: (binding) => new BaseRepository(binding),
});

interface FieldEncryptionRotationMigrationOptions {
	rls?: boolean;
}

function createFieldEncryptionRotationMigration(
	name: string,
	rotationOptions?: FieldEncryptionRotationMigrationOptions,
): Migration {
	const options = migrationFactoryOptions(
		'createFieldEncryptionRotationMigration',
		rotationOptions,
		['rls'],
	);

	return {
		name,
		async up(db) {
			await Schema.run(db, (schema) => {
				schema.create(checkpointTable.name, (table) => {
					table.string('run_id', 64).primary();
					table.bigInteger('tenant_id').nullable();
					table.string('definition_hash', 64);
					table.text('probe');
					table.string('lookup_probe', 64);
					table.text('cursor_id').nullable();
					table.string('claim_token', 36);
					table.boolean('completed').default(false);
				});
			});

			if (options.rls) {
				await db.unsafe(enableTenantRlsSql(checkpointTable.name));
			}
		},
		async down(db, context) {
			// Removing checkpoints would make interrupted operations appear never started.
			await guardMigrationRollback(context, {
				hasHistory: () => true,
				message: 'Encryption rotation checkpoints require explicit administrative archival.',
			});
			await Schema.run(db, (schema) => {
				schema.drop(checkpointTable.name);
			});
		},
	};
}

/** A fixed, value-free reason raised by the batch itself. */
class RotationFailure extends Error {}

interface FieldEncryptionRotationOptions<
	TEntity extends object,
	PK extends keyof TEntity & string,
	TRepository extends BaseRepository<TEntity, PK> = BaseRepository<TEntity, PK>,
> {
	session: DatabaseSession | TransactionSession;
	repository: RepositoryDefinition<TEntity, PK, TRepository>;
	/** Established tenant scope; caller supplies the selected session with its policy applied. */
	tenantId: number | null;
	/** A distinct durable run identity per table, tenant/filter scope and audit pass. */
	runId: string;
	scopeId: string;
	/** Required operator assertion: all application/worker/admin writers are stopped. Not an auth grant. */
	maintenanceMode: true;
	source: FieldEncryptionKeyring;
	target: FieldEncryptionKeyring;
	fields: readonly {
		column: Exclude<keyof TEntity & string, PK>;
		purpose: string;
		lookupColumn?: Exclude<keyof TEntity & string, PK>;
		/**
		 * `'encrypt'`: a rotation also encrypts plaintext values of this field under the target
		 * key (and sets their lookup). Without it, and in an audit, plaintext fails the batch.
		 */
		plaintext?: 'encrypt';
	}[];
	mode?: 'rotate' | 'audit';
	batchSize?: number;
	signal?: AbortSignal;
}

interface FieldEncryptionRotationBatch {
	processed: number;
	changed: number;
	completed: boolean;
}

/** One bounded transaction. Persisted cursors advance only with committed row writes. No RLS bypass. */
async function runFieldEncryptionRotationBatch<
	TEntity extends object,
	PK extends keyof TEntity & string,
	TRepository extends BaseRepository<TEntity, PK>,
>(
	options: FieldEncryptionRotationOptions<TEntity, PK, TRepository>,
): Promise<FieldEncryptionRotationBatch> {
	const table = options.repository.table;

	const batchSize = options.batchSize ?? 100;

	const mode = options.mode ?? 'rotate';

	if (
		options.maintenanceMode !== true ||
		(options.tenantId !== null &&
			(!Number.isSafeInteger(options.tenantId) || options.tenantId < 1)) ||
		!/^[A-Za-z0-9_-]{1,64}$/.test(options.runId) ||
		!/^[A-Za-z0-9_-]{1,64}$/.test(options.scopeId) ||
		!Number.isSafeInteger(batchSize) ||
		batchSize < 1 ||
		batchSize > 500 ||
		(mode !== 'rotate' && mode !== 'audit') ||
		options.fields.length < 1 ||
		options.fields.length > 16
	) {
		throw new TypeError('Invalid encryption rotation options.');
	}

	const fields = options.fields.map((field) => ({ ...field }));

	const writable = fields.flatMap((field) => [
		field.column,
		...(field.lookupColumn ? [field.lookupColumn] : []),
	]);

	if (
		new Set(writable).size !== writable.length ||
		writable.some(
			(column) => String(column) === table.primaryKey || !table.columns.includes(column),
		) ||
		fields.some(
			(field) =>
				!/^[A-Za-z0-9_-]{1,64}$/.test(field.purpose) ||
				(field.plaintext !== undefined && field.plaintext !== 'encrypt') ||
				(field.lookupColumn !== undefined &&
					(typeof field.lookupColumn !== 'string' ||
						field.purpose !== 'email' ||
						!table.columns.includes(field.lookupColumn))),
		)
	) {
		throw new TypeError('Invalid encryption rotation fields.');
	}

	const definition = createHash('sha256')
		.update(
			JSON.stringify({
				table: table.name,
				primaryKey: table.primaryKey,
				scope: options.scopeId,
				tenant: options.tenantId,
				fields,
				mode,
				target: options.target.activeKeyId,
			}),
		)
		.digest('hex');

	const marker = `strata:rotation:${definition}`;

	try {
		options.signal?.throwIfAborted();

		return await options.session.transaction(async (transaction) => {
			const checkpoints = transaction.repository(fieldEncryptionRotationRepository);

			await checkpoints.upsert(
				{
					run_id: options.runId,
					tenant_id: options.tenantId,
					definition_hash: definition,
					probe: options.target.encrypt(marker, 'rotation'),
					lookup_probe: options.target.lookup(marker),
					cursor_id: null,
					claim_token: randomUUID(),
					completed: false,
				},
				['run_id'],
				[],
			);
			const checkpoint = await checkpoints.firstOrNull({ run_id: options.runId });

			if (
				!checkpoint ||
				checkpoint.definition_hash !== definition ||
				options.target.decrypt(checkpoint.probe, 'rotation') !== marker ||
				checkpoint.lookup_probe !== options.target.lookup(marker)
			) {
				throw new RotationFailure('Incompatible checkpoint');
			}

			const savedCursor = checkpoint.cursor_id === null ? null : Number(checkpoint.cursor_id);

			if (
				checkpoint.cursor_id !== null &&
				(typeof checkpoint.cursor_id !== 'string' ||
					!/^(0|[1-9][0-9]*)$/.test(checkpoint.cursor_id) ||
					!Number.isSafeInteger(savedCursor))
			) {
				throw new RotationFailure('Invalid cursor');
			}

			if (checkpoint.completed) {
				return { processed: 0, changed: 0, completed: true };
			}

			const claim = randomUUID();

			if (
				(await checkpoints.updateWhere(
					{ claim_token: claim },
					{ where: { run_id: options.runId, claim_token: checkpoint.claim_token } },
				)) !== 1
			) {
				throw new RotationFailure('Checkpoint ownership changed');
			}

			const repository = transaction.repository(options.repository);

			const where: QueryWhere<TEntity> = {};

			if (savedCursor !== null) {
				Object.assign(where, { [table.primaryKey]: op({ gt: savedCursor }) });
			}

			const columns = Array.from(new Set([table.primaryKey, ...writable]));

			const rows = await repository
				.query(where)
				.withTrashed()
				.orderBy({ column: table.primaryKey, direction: 'ASC' })
				.project(columns, batchSize + 1);

			let cursor = savedCursor;

			let changed = 0;

			for (const row of rows.slice(0, batchSize)) {
				options.signal?.throwIfAborted();
				const id = row[table.primaryKey];

				if (
					typeof id !== 'number' ||
					!Number.isSafeInteger(id) ||
					id < 0 ||
					(cursor !== null && id <= cursor)
				) {
					throw new RotationFailure('Unsupported identity');
				}

				const predicates: QueryWhere<TEntity> = {};

				Object.assign(predicates, { [table.primaryKey]: id });
				const changes = new Map<Exclude<keyof TEntity & string, PK>, string>();

				for (const field of fields) {
					const value = row[field.column];

					Object.assign(predicates, { [field.column]: value });

					if (value === null) {
						if (field.lookupColumn && row[field.lookupColumn] !== null) {
							throw new RotationFailure('Invalid null lookup');
						}

						if (field.lookupColumn) {
							Object.assign(predicates, { [field.lookupColumn]: null });
						}

						continue;
					}

					if (typeof value !== 'string') {
						throw new RotationFailure('Unencrypted field');
					}

					const encrypted = value.startsWith('enc:');

					if (!encrypted && (mode === 'audit' || field.plaintext !== 'encrypt')) {
						throw new RotationFailure('Unencrypted field');
					}

					const current = value.startsWith(`enc:v2:${options.target.activeKeyId}:`);

					const plaintext = encrypted
						? (current ? options.target : options.source).decrypt(value, field.purpose)
						: value;

					const normalized = field.purpose === 'email' ? normalizeEmail(plaintext) : plaintext;

					if (mode === 'audit' && !current) {
						throw new RotationFailure('Historical ciphertext remains');
					}

					if (!current && mode === 'rotate') {
						changes.set(field.column, options.target.encrypt(normalized, field.purpose));
					}

					if (field.lookupColumn) {
						const stored: unknown = row[field.lookupColumn];

						const lookup = typeof stored === 'string' || stored === null ? stored : undefined;

						const targetLookup = options.target.lookup(normalized);

						// A plaintext row may carry no lookup yet, or the normalized address itself.
						const accepted = encrypted
							? [options.source.lookup(normalized), targetLookup]
							: [null, normalized, targetLookup];

						if (lookup === undefined || !accepted.includes(lookup)) {
							throw new RotationFailure('Incompatible lookup');
						}

						Object.assign(predicates, { [field.lookupColumn]: lookup });

						if (lookup !== targetLookup) {
							if (mode === 'audit') {
								throw new RotationFailure('Historical lookup remains');
							}

							changes.set(field.lookupColumn, targetLookup);
						}
					}
				}

				if (changes.size) {
					// Fields and string/null storage values were validated above; bulk writes bypass model casts/hooks.
					const count = await repository.updateWhere(
						Object.fromEntries(changes) as UpdateValues<TEntity, PK>,
						{
							where: predicates,
							withTrashed: true,
						},
					);

					if (count !== 1) {
						throw new RotationFailure('Record changed concurrently');
					}

					const identity: QueryWhere<TEntity> = {};

					Object.assign(identity, { [table.primaryKey]: id });
					const persisted = await repository
						.query(identity)
						.withTrashed()
						.project([...changes.keys()], 2);

					if (
						persisted.length !== 1 ||
						[...changes].some(([column, value]) => persisted[0]?.[column] !== value)
					) {
						throw new RotationFailure('Stored value changed');
					}

					changed++;
				}

				cursor = id;
			}

			options.signal?.throwIfAborted();
			const completed = rows.length <= batchSize;

			if (
				(await checkpoints.updateWhere(
					{ cursor_id: cursor === null ? null : String(cursor), completed },
					{ where: { run_id: options.runId, claim_token: claim } },
				)) !== 1
			) {
				throw new RotationFailure('Checkpoint ownership lost');
			}

			return { processed: Math.min(rows.length, batchSize), changed, completed };
		});
	} catch (error) {
		// The message names only this module's own fixed reasons, never row IDs, values, SQL,
		// constraint names or key IDs. The cause keeps the original error for operator logs.
		const reason = error instanceof RotationFailure ? ` Reason: ${error.message}.` : '';

		throw new Error(
			`Encryption rotation batch failed; resume using its persisted checkpoint.${reason}`,
			{ cause: error },
		);
	}
}

export type {
	FieldEncryptionRotationBatch,
	FieldEncryptionRotationMigrationOptions,
	FieldEncryptionRotationOptions,
};
export {
	createFieldEncryptionRotationMigration,
	fieldEncryptionRotationRepository,
	runFieldEncryptionRotationBatch,
};
