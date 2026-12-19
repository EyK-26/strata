import { expect, test } from 'bun:test';

import { BaseRepository } from '@getstrata/core/database/baseRepository';
import { defineModel, defineRepository } from '@getstrata/core/database/definitions';
import { Model, op } from '@getstrata/core/database/model';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';

import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';

type Row = {
	id: number;
	bucket: string;
	label: string;
	deleted_at: Date | null;
	metadata: { tags: string[] } | null;
};

const table = defineTable<Row, 'id'>({
	name: 'batch_contract_rows',
	primaryKey: 'id',
	columns: ['id', 'bucket', 'label', 'deleted_at', 'metadata'],
	softDeletes: true,
});

class BatchRepository extends BaseRepository<Row, 'id'> {
	countVisible(where = {}): Promise<number> {
		return this.countWhere(where);
	}
}

const rows = defineRepository({
	name: 'batch.contract.rows',
	table,
	dependencies: [],
	create: (binding) => new BatchRepository(binding),
});

const transformedRows = defineRepository({
	name: 'batch.transformed.rows',
	table,
	dependencies: [],
	create: (binding) => new BatchRepository(binding),
	hooks: {
		async transformWrite(action, values, _binding, operation) {
			if (
				values.label === 'reject' ||
				(operation === 'updateWhere' && values.label === 'row-dependent')
			) {
				throw new Error('Requires individual update');
			}

			if (values.label === 'unknown') {
				const invalid = { ...values, misspelled: 'column' };

				return invalid;
			}

			if (operation === 'upsert') {
				if (values.label === 'remove') {
					return { id: values.id };
				}

				if (values.label?.startsWith('independent:')) {
					return { ...values, bucket: values.bucket?.toLowerCase() };
				}

				if (values.label?.startsWith('derived:')) {
					const bucket = values.bucket?.toLowerCase();

					// metadata is a companion derived only from the insert-only bucket.
					return { ...values, bucket, metadata: { tags: [`digest:${bucket}`] } };
				}

				if (values.label?.startsWith('raw:')) {
					return { ...values, bucket: `index:${values.label}` };
				}
			}

			return {
				...values,
				label: `${action}:${values.label}`,
				...(operation === 'upsert' ? { bucket: `index:${values.label}` } : {}),
			};
		},
	},
});

class Entry extends Model<Row, 'id'> {
	label() {
		return this.get('label');
	}
}

const entries = defineModel({
	name: 'BatchContractEntry',
	repository: rows,
	dependencies: [],
	attributes: { timestamps: false },
	construct: (state, binding) => new Entry(state, binding),
});

const openEntries = defineModel({
	name: 'BatchContractOpenEntry',
	repository: rows,
	dependencies: [],
	attributes: { timestamps: false, guarded: [] },
	construct: (state, binding) => new Entry(state, binding),
});

async function fixture(
	work: (database: DatabaseSession, statements: Array<{ text: string }>) => Promise<void>,
) {
	await withIsolatedPostgres(async (database) => {
		const statements: Array<{ text: string }> = [];

		const native = await createNativePersistenceApplication(
			{
				default: 'main',
				connections: { main: isolatedConnection(database) },
				repositories: [rows, transformedRows],
				models: [entries, openEntries],
			},
			(statement) => statements.push(statement),
		);

		try {
			await native.run(async (selected) => {
				await selected.execute({
					text: 'CREATE TABLE batch_contract_rows (id INTEGER PRIMARY KEY, bucket TEXT, label TEXT, deleted_at TIMESTAMPTZ, metadata JSONB)',
					params: [],
				});
				await selected.execute({
					text: `INSERT INTO batch_contract_rows VALUES
						(8,'a','eight',NULL),(2,'a','two',NULL),(5,'a','five',NULL),
						(6,'b','six',NULL),(1,'b','one',NULL),(4,'c','four',NULL),
						(7,'d','seven',NULL),(9,'z','deleted',NOW()),(10,'z','ten',NULL)`,
					params: [],
				});
				statements.length = 0;
				await work(selected, statements);
			});
		} finally {
			await native.close();
		}
	}, 'batch_contracts');
}

test('chunk supplies a primary-key order and retains explicit orders, bounds and early stop', () =>
	fixture(async (database) => {
		const repository = database.repository(rows);

		const ids: number[] = [];

		const query = repository.query().where({ id: op({ lt: 9 }) });

		const chunked = query.chunk(2, async (batch) => {
			ids.push(...batch.map((row) => row.id));
		});

		query.where({ id: op({ gt: 99 }) });
		await chunked;
		expect(ids).toEqual([1, 2, 4, 5, 6, 7, 8]);
		const bounded: number[] = [];

		await repository
			.query()
			.where({ id: op({ lt: 9 }) })
			.orderBy({ bucket: 'desc' })
			.offset(1)
			.limit(4)
			.chunk(2, async (batch) => {
				bounded.push(...batch.map((row) => row.id));
			});
		expect(bounded).toEqual([4, 1, 6, 2]);
		let callbacks = 0;

		await repository
			.query()
			.limit(0)
			.chunk(2, async () => {
				callbacks++;
			});
		expect(callbacks).toBe(0);
		await repository.query().chunk(2, async () => {
			callbacks++;

			return false;
		});
		expect(callbacks).toBe(1);
	}));

test('chunkById visits model rows once while callbacks delete prior batches', () =>
	fixture(async (database) => {
		const ids: number[] = [];

		await database
			.model(entries)
			.query()
			.where({ bucket: 'a' })
			.chunkById(1, async (batch) => {
				for (const model of batch) {
					expect(model).toBeInstanceOf(Entry);
					expect(model.label()).toBeTruthy();
					ids.push(model.id);
					await model.delete();
				}
			});
		expect(ids).toEqual([2, 5, 8]);
		expect(await database.repository(rows).query().where({ bucket: 'a' }).count()).toBe(0);
		const bounded: number[] = [];

		await database
			.repository(rows)
			.query()
			.offset(1)
			.limit(2)
			.chunkById(1, (batch) => {
				bounded.push(...batch.map((row) => row.id));
			});
		expect(bounded).toEqual([4, 6]);
	}));

test('lazy is deferred, captures its query and stops fetching when the consumer breaks', () =>
	fixture(async (database, statements) => {
		const query = database.repository(rows).query().limit(5);

		const lazy = query.lazy(2);

		query.where({ id: 99 });
		expect(statements).toHaveLength(0);
		const ids: number[] = [];

		for await (const row of lazy) {
			ids.push(row.id);
			break;
		}

		expect(ids).toEqual([1]);
		expect(statements.filter((statement) => statement.text.startsWith('SELECT'))).toHaveLength(1);
		const models: Entry[] = [];

		for await (const model of database.model(entries).query().limit(3).lazy(2)) {
			expect(model).toBeInstanceOf(Entry);
			models.push(model);
		}

		expect(models.map((model) => model.id)).toEqual([1, 2, 4]);
		expect(models.map((model) => model.label())).toEqual(['one', 'two', 'four']);
		const direct: number[] = [];

		for await (const row of database.repository(rows).lazy(1, { limit: 2, offset: 1 })) {
			direct.push(row.id);
		}

		expect(direct).toEqual([2, 4]);
		await expect(database.repository(rows).query().lazy(0).next()).rejects.toThrow('Chunk size');
	}));

test('grouped iteration handles short pages and validates cursor projections before SQL', () =>
	fixture(async (database, statements) => {
		const repository = database.repository(rows);

		expect(await repository.countVisible()).toBe(8);
		const start = statements.length;

		await expect(repository.lazy(2, { offset: -1 }).next()).rejects.toThrow('non-negative');
		await expect(
			repository.chunkById(2, async () => undefined, { groupBy: 'bucket' }),
		).rejects.toThrow('ungrouped');
		await expect(
			repository.chunkById(2, async () => undefined, {
				select: [{ kind: 'column', table: table.name, column: 'bucket' }],
			}),
		).rejects.toThrow('selected primary key');
		expect(statements).toHaveLength(start);

		for (const groupBy of ['bucket', ['bucket']] as const) {
			const seen: string[] = [];

			for await (const row of repository.lazy(8, {
				groupBy: typeof groupBy === 'string' ? groupBy : [...groupBy],
				select: [{ kind: 'column', table: table.name, column: 'bucket' }],
			})) {
				seen.push(row.bucket);
			}

			expect(seen).toEqual(['a', 'b', 'c', 'd', 'z']);
		}

		const ids: number[] = [];

		await repository.chunkById(
			3,
			async (batch) => {
				ids.push(...batch.map((row) => row.id));

				return undefined;
			},
			{ select: [{ kind: 'column', table: table.name, column: 'id' }] },
		);
		expect(ids).toEqual([1, 2, 4, 5, 6, 7, 8, 10]);
	}));

test('grouped count and pagination count matching groups with WHERE, HAVING and soft deletes', () =>
	fixture(async (database) => {
		const repository = database.repository(rows);

		expect(
			await repository
				.query()
				.where({ id: op({ lt: 9 }) })
				.groupBy('bucket')
				.count(),
		).toBe(4);
		expect(
			await database
				.model(entries)
				.query()
				.groupBy('bucket')
				.having({ bucket: op({ in: ['a', 'b'] }) })
				.count(),
		).toBe(2);
		const fetchPage = (page: number) =>
			repository.paginate({
				page,
				perPage: 1,
				where: { id: op({ lt: 9 }) },
				select: [{ kind: 'column', table: table.name, column: 'bucket' }],
				groupBy: 'bucket',
				having: { bucket: op({ in: ['a', 'b'] }) },
				orderBy: { bucket: 'asc' },
			});

		const first = await fetchPage(1);

		const second = await fetchPage(2);

		expect(first.meta.total).toBe(2);
		expect(second.meta.total).toBe(2);
		expect(first.data.map((row) => row.bucket)).toEqual(['a']);
		expect(second.data.map((row) => row.bucket)).toEqual(['b']);
		expect(await repository.query().groupBy('bucket').having({ bucket: 'missing' }).count()).toBe(
			0,
		);
		expect(await repository.query().onlyTrashed().groupBy('bucket').count()).toBe(1);
		await database.execute({
			text: 'CREATE TABLE batch_notes (row_id INTEGER)',
			params: [],
		});
		await database.execute({
			text: 'INSERT INTO batch_notes VALUES (2),(2),(2),(1)',
			params: [],
		});
		expect(
			await repository
				.query()
				.join('batch_contract_rows.id', 'batch_notes.row_id')
				.groupBy('bucket')
				.count(),
		).toBe(2);
	}));

test('default chunk safely deletes every visible row without skipping shifted batches', () =>
	fixture(async (database) => {
		const visited: number[] = [];

		const repository = database.repository(rows);

		await repository.query().chunk(3, async (batch) => {
			const ids = batch.map((row) => row.id);

			visited.push(...ids);
			expect(await repository.deleteWhere({ where: { id: op({ in: ids }) } })).toBe(ids.length);
		});
		expect(visited).toEqual([1, 2, 4, 5, 6, 7, 8, 10]);
		expect(await repository.countVisible()).toBe(0);
	}));

test('empty operators never reach SQL alongside a valid predicate', () =>
	fixture(async (database, statements) => {
		const repo = database.repository(rows);

		const where = { bucket: 'a', id: op({} as never) };

		await expect(repo.countVisible(where)).rejects.toThrow(TypeError);
		await expect(repo.updateWhere({ label: 'new' }, { where })).rejects.toThrow(TypeError);
		await expect(repo.updateWhereReturning({ label: 'new' }, ['id'], { where })).rejects.toThrow(
			TypeError,
		);
		await expect(repo.deleteWhere({ where })).rejects.toThrow(TypeError);
		await expect(database.model(entries).query().where(where).get()).rejects.toThrow(TypeError);
		await expect(repo.query().where(where).first()).rejects.toThrow(TypeError);
		expect(statements).toEqual([]);
	}));

test('repository transforms cover supplied payloads and reject unsupported expressions before SQL', () =>
	fixture(async (database, statements) => {
		const repo = database.repository(transformedRows);

		expect(
			await repo.insertMany([
				{ id: 11, label: 'one' },
				{ id: 12, label: 'two' },
			]),
		).toBe(2);
		expect(statements.filter(({ text }) => text.includes('INSERT INTO'))).toHaveLength(1);
		expect(
			await repo
				.query()
				.where({ id: op({ gte: 11 }) })
				.orderBy({ id: 'asc' })
				.pluck('label'),
		).toEqual(['created:one', 'created:two']);
		expect(
			await repo
				.query()
				.where({ id: op({ gte: 11 }) })
				.update({ label: 'both' }),
		).toBe(2);
		expect(
			await repo
				.query()
				.where({ id: op({ gte: 11 }) })
				.pluck('label'),
		).toEqual(['updated:both', 'updated:both']);
		expect(
			await repo.updateWhereReturning({ label: 'last' }, ['label'], { where: { id: 12 } }),
		).toEqual([{ label: 'updated:last' }]);
		expect((await repo.upsert({ id: 11, label: 'again' }, ['id']))?.label).toBe('created:again');
		statements.length = 0;
		await expect(
			repo.insertMany([
				{ id: 13, label: 'first' },
				{ id: 14, label: 'reject' },
			]),
		).rejects.toThrow('Requires individual update');
		await expect(
			repo.updateWhere({ label: 'row-dependent' }, { where: { id: 11 } }),
		).rejects.toThrow('Requires individual update');
		await expect(repo.incrementById(11, 'label')).rejects.toThrow('transformWrite');
		await expect(repo.decrementById(11, 'label')).rejects.toThrow('transformWrite');
		expect(statements).toEqual([]);
	}));

test('upsert cannot silently omit a transformed companion column on conflict', () =>
	fixture(async (database, statements) => {
		const repo = database.repository(transformedRows);

		const values = { id: 11, label: 'next' };

		expect(await repo.upsert({ id: 11, label: 'first' }, ['id'])).toMatchObject({
			label: 'created:first',
			bucket: 'index:first',
		});
		statements.length = 0;
		await expect(repo.upsert(values, ['id'], ['label'])).rejects.toThrow('bucket');
		expect(statements).toEqual([]);
		expect(await repo.upsert(values, ['id'], [])).toBeNull();
		expect(await repo.findById(11)).toMatchObject({
			label: 'created:first',
			bucket: 'index:first',
		});
		expect(await repo.upsert(values, ['id'], ['label', 'bucket'])).toMatchObject({
			label: 'created:next',
			bucket: 'index:next',
		});
		expect(await repo.upsert({ id: 11, label: 'default' }, ['id'])).toMatchObject({
			label: 'created:default',
			bucket: 'index:default',
		});
	}));

test('upsert rejects removed update columns and omitted transformed values before SQL', () =>
	fixture(async (database, statements) => {
		const repo = database.repository(transformedRows);

		const values = { id: 8, label: 'next' };

		statements.length = 0;
		await expect(repo.upsert({ ...values, bucket: undefined }, ['id'], ['label'])).rejects.toThrow(
			'bucket',
		);
		await expect(repo.upsert({ ...values, bucket: 'stale' }, ['id'], ['label'])).rejects.toThrow(
			'bucket',
		);
		await expect(repo.upsert({ ...values, label: 'remove' }, ['id'], ['label'])).rejects.toThrow(
			'label',
		);
		await expect(repo.upsert(values, ['id'], ['label', 'bucket', 'deleted_at'])).rejects.toThrow(
			'deleted_at',
		);
		expect(statements).toEqual([]);
		expect(await repo.findById(8)).toMatchObject({ label: 'eight', bucket: 'a' });
	}));

test('upsert permits an explicitly insert-only normalization while keeping companion columns protected', () =>
	fixture(async (database, statements) => {
		const repo = database.repository(transformedRows);

		const options = { insertOnlyColumns: ['bucket'] } as const;

		const input = { id: 11, label: 'independent:first', bucket: 'UPPER' };

		expect(await repo.upsert(input, ['id'], ['label'], options)).toMatchObject({
			label: 'independent:first',
			bucket: 'upper',
		});
		expect(
			await repo.upsert(
				{ ...input, label: 'independent:second', bucket: 'NEW' },
				['id'],
				['label'],
				options,
			),
		).toMatchObject({
			label: 'independent:second',
			bucket: 'upper',
		});
		statements.length = 0;
		await expect(repo.upsert({ ...input, label: 'raw:third' }, ['id'], ['label'])).rejects.toThrow(
			'transformWrite added or changed bucket',
		);
		await expect(
			repo.upsert({ id: 11, label: 'raw:third' }, ['id'], ['label'], options),
		).rejects.toThrow('requires a supplied value');
		await expect(repo.upsert(input, ['id'], undefined, options)).rejects.toThrow(
			'explicit updateColumns',
		);
		await expect(repo.upsert(input, ['id'], ['bucket'], options)).rejects.toThrow('excluded');
		await expect(
			repo.upsert(input, ['id'], ['label'], { insertOnlyColumns: ['misspelled' as never] }),
		).rejects.toThrow('insertOnlyColumns includes undeclared column misspelled');
		expect(statements).toEqual([]);
	}));

test('an insert-only companion that the hook derives must be supplied by the caller', () =>
	fixture(async (database, statements) => {
		const repo = database.repository(transformedRows);

		const input = { id: 12, label: 'derived:first', bucket: 'UPPER' };

		statements.length = 0;
		// Strata sees the hook's output, not its inputs: the companion is not inferred.
		await expect(
			repo.upsert(input, ['id'], ['label'], { insertOnlyColumns: ['bucket'] }),
		).rejects.toThrow('transformWrite added or changed metadata');
		// A hook-added column cannot be declared insert-only. The counterexample: the hook
		// derives bucket from label for raw: rows, so an insert-only bucket would stay
		// stale while label changes on conflict. Strata cannot tell the two hooks apart.
		await expect(
			repo.upsert(input, ['id'], ['label'], { insertOnlyColumns: ['bucket', 'metadata'] }),
		).rejects.toThrow('requires a supplied value excluded from explicit updateColumns: metadata.');
		await expect(
			repo.upsert({ id: 12, label: 'raw:first' }, ['id'], ['label'], {
				insertOnlyColumns: ['bucket'],
			}),
		).rejects.toThrow('requires a supplied value excluded from explicit updateColumns: bucket.');
		expect(statements).toEqual([]);

		// The caller declares the companion by supplying it, computed from insert-only input.
		const options = { insertOnlyColumns: ['bucket', 'metadata'] } as const;

		expect(
			await repo.upsert(
				{ ...input, metadata: { tags: ['digest:upper'] } },
				['id'],
				['label'],
				options,
			),
		).toMatchObject({
			label: 'derived:first',
			bucket: 'upper',
			metadata: { tags: ['digest:upper'] },
		});
		expect(
			await repo.upsert(
				{ ...input, label: 'derived:second', bucket: 'NEW', metadata: { tags: ['digest:new'] } },
				['id'],
				['label'],
				options,
			),
		).toMatchObject({
			label: 'derived:second',
			bucket: 'upper',
			metadata: { tags: ['digest:upper'] },
		});
	}));

test('upsert rejects undeclared input, conflict, update and transformed columns before SQL', () =>
	fixture(async (database, statements) => {
		const repo = database.repository(transformedRows);

		const values = { id: 11, label: 'next' };

		const invalid = { ...values, misspelled: 'column' };

		await expect(repo.upsert(invalid, ['id'])).rejects.toThrow(
			'Upsert values include undeclared column misspelled',
		);
		await expect(repo.upsert(values, ['misspelled' as never])).rejects.toThrow(
			'conflictColumns includes undeclared column misspelled',
		);
		await expect(repo.upsert(values, ['id'], ['misspelled' as never])).rejects.toThrow(
			'updateColumns includes undeclared column misspelled',
		);
		await expect(repo.upsert({ ...values, label: 'unknown' }, ['id'], [])).rejects.toThrow(
			'transformWrite returned undeclared upsert column misspelled',
		);
		expect(statements).toEqual([]);
	}));

test('every repository and model write rejects undeclared keys before SQL', () =>
	fixture(async (database, statements) => {
		const before = await database.execute({
			text: 'SELECT * FROM batch_contract_rows ORDER BY id',
			params: [],
		});

		statements.length = 0;

		for (const definition of [rows, transformedRows]) {
			const repo = database.repository(definition);

			// Each write method with one row of caller input; undeclared keys are merged in.
			const writes: Record<string, (extra: object) => Promise<unknown>> = {
				create: (extra) => repo.create({ id: 30, label: 'new', ...extra }),
				insertMany: (extra) =>
					repo.insertMany([
						{ id: 31, label: 'first' },
						{ id: 32, label: 'second', ...extra },
					]),
				upsert: (extra) => repo.upsert({ id: 2, label: 'next', ...extra }, ['id']),
				updateById: (extra) => repo.updateById(2, { label: 'next', ...extra }),
				updateByIdOrThrow: (extra) => repo.updateByIdOrThrow(2, { label: 'next', ...extra }),
				updateWhere: (extra) => repo.updateWhere({ label: 'next', ...extra }, { where: { id: 2 } }),
				updateWhereReturning: (extra) =>
					repo.updateWhereReturning({ label: 'next', ...extra }, ['id'], { where: { id: 2 } }),
				...(definition === rows
					? {
							incrementById: (extra: object) => repo.incrementById(2, 'id', 0, extra),
							decrementById: (extra: object) => repo.decrementById(2, 'id', 0, extra),
						}
					: {}),
			};

			for (const [method, write] of Object.entries(writes)) {
				for (const [key, extra] of [
					['misspelled', { misspelled: 'column' }],
					['Symbol(hidden)', { [Symbol('hidden')]: 'column' }],
				] as const) {
					await expect(
						write(extra).then(
							() => 'resolved',
							(error: unknown) => String(error),
						),
					).resolves.toMatch(
						new RegExp(
							`^TypeError: [A-Za-z]+ values include undeclared column ${key.replace(/[()]/g, '\\$&')} on batch_contract_rows\\.$`,
						),
					);
					expect({ method, key, statements }).toEqual({ method, key, statements: [] });
				}
			}
		}

		// A hook that adds an undeclared column is rejected on every transformed write.
		const repo = database.repository(transformedRows);

		for (const write of [
			() => repo.create({ id: 30, label: 'unknown' }),
			() => repo.insertMany([{ id: 30, label: 'unknown' }]),
			() => repo.updateById(2, { label: 'unknown' }),
			() => repo.updateWhere({ label: 'unknown' }, { where: { id: 2 } }),
			() => repo.updateWhereReturning({ label: 'unknown' }, ['id'], { where: { id: 2 } }),
		]) {
			await expect(write()).rejects.toThrow(
				'Write values include undeclared column misspelled on batch_contract_rows.',
			);
		}

		// Set-based updates still refuse to rewrite the primary key.
		await expect(
			database.repository(rows).updateWhere({ id: 40 } as never, { where: { id: 2 } }),
		).rejects.toThrow('Conditional updates require declared non-primary-key columns.');

		const models = database.model(openEntries);

		for (const write of [
			() => models.create({ id: 30, label: 'new', misspelled: 'column' } as never),
			() => models.insertMany([{ id: 30, label: 'new', misspelled: 'column' } as never]),
		]) {
			await expect(write()).rejects.toThrow(
				'values include undeclared column misspelled on batch_contract_rows.',
			);
		}

		expect(statements).toEqual([]);
		expect(
			await database.execute({ text: 'SELECT * FROM batch_contract_rows ORDER BY id', params: [] }),
		).toEqual(before);
	}));

test('an explicit update list can exclude unchanged detached values', () =>
	fixture(async (database) => {
		const repo = database.repository(transformedRows);

		const record = await repo.upsert(
			{ id: 8, label: 'updated', deleted_at: new Date('2024-01-01'), metadata: { tags: ['tag'] } },
			['id'],
			['label', 'bucket'],
		);

		expect(record).toMatchObject({
			label: 'created:updated',
			bucket: 'index:updated',
			deleted_at: null,
			metadata: null,
		});
	}));

test('a hook may supply a conflict key without adding it to the update list', () =>
	fixture(async (database) => {
		await database.execute({
			text: 'CREATE UNIQUE INDEX unique_batch_key ON batch_contract_rows(id, bucket)',
			params: [],
		});
		const repo = database.repository(transformedRows);

		const values = { id: 11, label: 'first' };

		await repo.upsert(values, ['id']);
		expect(await repo.upsert(values, ['id', 'bucket'], ['label'])).toMatchObject({
			label: 'created:first',
			bucket: 'index:first',
		});
	}));
