import type { BoundModel } from '#core/database/definitions';
import { Model } from '#core/database/model';
import { defineModel, field } from '#core/database/modelAuthoring';
import { op } from '#core/database/queryExpression';
import { defineTable } from '#core/database/table';
/** Compiled against source and packed public declarations; never executed. */
import type { TableQuery } from '#core/database/tableQuery';
import type { ModelWhere, ModelWriteValues } from '#core/database/types';

type Row = {
	id: number;
	title: string;
	price: number;
	active: boolean;
	note: string | null;
	created_at: Date;
	metadata?: { gt: number } | null;
	untyped?: unknown;
	// biome-ignore lint/suspicious/noExplicitAny: Verify that any-valued columns still reject operators.
	any_data?: any;
};

export const modelInputTable = defineTable<Row, 'id'>({
	name: 'products',
	primaryKey: 'id',
	columns: [
		'id',
		'title',
		'price',
		'active',
		'note',
		'created_at',
		'metadata',
		'untyped',
		'any_data',
	],
});

class Product extends Model<Row, 'id'> {
	label(): string {
		return this.get('title');
	}
}

class Featured extends Product {
	featured(): boolean {
		return true;
	}
}

class Plain extends Model<Row, 'id'> {}

export async function modelInputContracts(
	products: BoundModel<Row, 'id', Product>,
	featured: BoundModel<Row, 'id', Featured>,
	plain: BoundModel<Row, 'id', Plain>,
	tableQuery: TableQuery<Row, 'id'>,
): Promise<void> {
	// Defaults/generated/timestamp/nullable columns need not be provided on every write.
	const input: ModelWriteValues<Row> = { title: 'book', price: 10, note: null };

	const product: Product = await products.create(input, { active: true });

	const subclass: Featured = await featured.create({ title: 'book' });

	subclass.featured();
	product.label();
	await plain.create({ title: 'plain' });
	await products.firstOrNew({ title: 'book', active: true, note: null, created_at: new Date() });
	await products.firstOrCreate({ title: 'book', price: 10 }, { metadata: { gt: 1 } });
	await products.updateOrCreate({ title: 'book', metadata: null, untyped: 'raw', any_data: 1n });
	await products.where({ price: op({ gte: 10 }), active: true, note: op({ isNull: true }) }).get();
	await products
		.query()
		.where((builder) =>
			builder
				.where({ title: op({ ilike: '%book%' }) })
				.orWhere((nested) => nested.where({ price: op({ in: [1, 2] }) })),
		)
		.get();
	await products
		.query()
		.whereIn('price', [1, 2])
		.whereNotIn('title', ['other'])
		.whereNull('note')
		.whereNotNull('title')
		.orderBy({ price: 'desc' })
		.get();
	const where: ModelWhere<Row> = { note: null };

	await products.firstWhere(where);
	await products.firstWhere({ price: op({ gte: 10 }) });
	await products.all();
	products.newFromRecord({
		id: 1,
		title: 'book',
		price: 10,
		active: true,
		note: null,
		created_at: new Date(),
	});
	// Explicitly trusted driver or partial records remain supported.
	products.newFromTrustedRecord({ id: 1, title: 'partial' });
	products.newFromRecord({ title: 'unsaved' }, false);
	await products
		.query()
		.whereDynamic({ 'products.price': op({ gte: 10 }) })
		.get();

	await tableQuery.upsert({ title: 'bulk' }, ['id']);
	await tableQuery
		.clone()
		.where({ 'products.price': op({ gte: 10 }) })
		.project(['id', 'title']);
	const dynamicColumn = Math.random() > 0.5 ? 'id' : 'title';

	// @ts-expect-error Selecting one of two columns cannot promise both.
	(await products.query().select(dynamicColumn).first())?.title.toUpperCase();
	// @ts-expect-error A dynamic tuple only guarantees the columns present in every selection.
	(await tableQuery.select(['id', dynamicColumn]).first())?.title.toUpperCase();
	(await tableQuery.select(['id', dynamicColumn]).first())?.id.toFixed();
	// @ts-expect-error Plain projections cannot promise a runtime-selected field either.
	(await tableQuery.project([dynamicColumn]))[0]?.id.toFixed();
	const projection = products.query().where({ active: true }).select('title', 'price');

	const rows: Array<Pick<Row, 'title' | 'price'>> = await projection.get();

	const first = await projection.first();

	if (first) {
		const title: string = first.title;

		const price: number = first.price;

		void [title, price];
		// @ts-expect-error A selected plain record is not a complete model.
		first.save();
		// @ts-expect-error Unselected fields are not promised.
		first.created_at;
	}

	// @ts-expect-error Unknown write column.
	await products.create({ titel: 'book' });
	// @ts-expect-error Wrong write scalar.
	await products.create({ price: '10' });
	// @ts-expect-error Forced attributes still have declared types.
	await products.create({ title: 'book' }, { active: 1 });
	// @ts-expect-error Nonnullable strings do not accept null.
	await products.create({ title: null });
	// @ts-expect-error Unknown query key.
	await products.where({ prcie: 10 });
	// @ts-expect-error Scalar values follow the field type.
	await products.where({ price: '10' });
	// @ts-expect-error Operator values follow the field type.
	await products.query().where({ price: op({ gte: '10' }) });
	// @ts-expect-error In operators follow the field type.
	await products.query().where({ active: op({ in: [1] }) });
	await products.query().where((builder) =>
		// @ts-expect-error Nested groups keep their typed filter.
		builder.where((nested) => nested.where({ price: '10' })),
	);
	await products.query().where((group) =>
		// @ts-expect-error A group only filters.
		group.limit(1),
	);
	// @ts-expect-error In helper values follow the selected field.
	products.query().whereIn('price', ['10']);
	// @ts-expect-error Helpers reject unknown columns.
	products.query().whereNull('missing');
	// @ts-expect-error Order helpers reject unknown columns.
	products.query().orderBy({ missing: 'asc' });
	// @ts-expect-error An empty match cannot identify a model.
	await products.updateOrCreate({}, { title: 'arbitrary' });
	// @ts-expect-error Find-or-create does not bypass write typing.
	products.firstOrCreate({ title: 'book' }, { price: '10' });
	// @ts-expect-error Match attributes require direct equality values even for eq().
	await products.firstOrNew({ price: op({ eq: 10 }) });
	// @ts-expect-error Operators are rejected even for a field with unknown values.
	await products.firstOrCreate({ untyped: op({ json: { gt: 1 } }) });
	// @ts-expect-error Operators are rejected even for a field typed as any.
	await products.updateOrCreate({ any_data: op({ isNull: true }) });
	// @ts-expect-error Structured attributes belong in the separate write values.
	await products.updateOrCreate({ metadata: { gt: 1 } });
	// @ts-expect-error Matching requires known columns.
	await products.firstOrCreate({ titel: 'book' });
	// @ts-expect-error Match scalars must have the field's type.
	await products.firstOrNew({ price: '10' });
	// @ts-expect-error Checked hydration requires a full declared row.
	products.newFromRecord({ id: 1, title: 'partial' });
	products.newFromRecord({
		id: 1,
		title: 'book',
		// @ts-expect-error Checked hydration rejects wrong scalar values.
		price: '10',
		active: true,
		note: null,
		created_at: new Date(),
	});
	// @ts-expect-error all() only takes zero arguments.
	await products.all({ orderBy: { id: 'desc' }, offset: 1 });
	// @ts-expect-error Query options belong on the fluent query.
	await products.firstWhere(where, { orderBy: { id: 'desc' } });
	// @ts-expect-error Unknown projection fields are rejected.
	products.query().select('missing');
	// @ts-expect-error Table projections retain selected fields only.
	(await tableQuery.clone().project(['title']))[0]?.price;
	// @ts-expect-error Numeric primary keys reject strings.
	await products.find('wrong-key');
	// @ts-expect-error Query primary keys retain their type.
	await products.query().findOrFail('wrong-key');
	void rows;
}

export async function tableSelectionContracts(query: TableQuery<Row, 'id'>) {
	const partial = { select: [{ kind: 'column' as const, table: 'products', column: 'id' }] };

	// @ts-expect-error Full-row options reject user-supplied projections, including named variables.
	query.withOptions(partial);
	// @ts-expect-error A partial result is never assignable to a complete entity.
	const entity: Row | null = await query.select(['id']).first();

	const onlyIds = query.select(['id']);

	// @ts-expect-error Projected get() omits unselected fields.
	(await onlyIds.get())[0]?.title;
	// @ts-expect-error Primary-key reads also return projected records.
	(await onlyIds.findById(1))?.title;
	// @ts-expect-error Offset pages retain the selected shape.
	(await onlyIds.paginate({ page: 1, perPage: 2 })).data[0]?.title;
	await onlyIds.chunk(5, async (rows) => {
		// @ts-expect-error A batch callback cannot access an unselected column.
		rows[0]?.title;
	});
	// @ts-expect-error Expression aliases are untyped, even when they match real columns.
	(await query.select(partial.select).get())[0]?.id;
	const page = await query.projectKeyset(['id'], {
		perPage: 2,
		orderBy: [{ column: 'id', direction: 'asc' }],
	});

	// @ts-expect-error Keyset projections also exclude unselected columns.
	page.data[0]?.title;

	return [entity, (await onlyIds.first())?.id, page.data[0]?.id];
}

class Note extends defineModel({
	table: 'notes',
	fields: { id: field.number(), book_id: field.number(), sent_at: field.timestamp() },
}) {}

class Book extends defineModel({ table: 'books', fields: { id: field.number() } }) {
	notes() {
		return this.hasMany(Note, 'book_id');
	}
}

/** Writes through a relation take what the model's own `create` takes. */
export async function relationInputContracts(book: Book): Promise<void> {
	const sent_at = '2026-01-01T00:00:00Z';

	await book.notes().create({ sent_at });
	await book.notes().createMany([{ sent_at }]);
	await book.notes().save({ sent_at });
	// @ts-expect-error A number is not a date.
	await book.notes().create({ sent_at: 1 });

	const page = await book.notes().paginate({ page: 1, perPage: 2 });

	page.data[0]?.get('sent_at');
	// @ts-expect-error A page of a relation holds the related models.
	page.data[0]?.get('title');
	(await book.notes().query().whereNotNull('sent_at').get())[0]?.get('sent_at');
	// @ts-expect-error The relation's query knows the related model's columns.
	book.notes().query().whereNotNull('title');
}
