/** Compiled against source and packed declarations; never executed. */
import { DB } from '#core/database/model';
import { defineModel, field } from '#core/database/modelAuthoring';
import type { ModelAttributes, ModelQueryResult } from '#core/database/modelQuery';
import { op } from '#core/database/queryExpression';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';

class Category extends defineModel({
	table: 'authoring_contract_categories',
	fields: { id: field.number(), name: field.string() },
}) {
	static $fillable = ['name'] as const;
	static $timestamps = false;
	label(): string {
		return this.get('name');
	}
	notes() {
		return this.hasMany(() => Note, 'category_id');
	}
}

class Note extends defineModel({
	table: 'authoring_contract_notes',
	fields: {
		id: field.number(),
		category_id: field.nullable(field.number()),
		body: field.string(),
		pinned: field.boolean(),
		created_at: field.timestamp(),
	},
}) {
	static $fillable = ['body', 'category_id'] as const;
	static $timestamps = false;
	upperBody(): string {
		return this.get('body').toUpperCase();
	}
	category() {
		return this.belongsTo(Category, 'category_id');
	}
}

class CatalogItem extends defineModel({
	table: 'authoring_contract_catalog_items',
	fields: { sku: field.string(), active: field.boolean() },
	primaryKey: 'sku',
}) {}

const catalogItems = defineTable<{ sku: string; active: boolean }, 'sku'>({
	name: 'authoring_contract_catalog_items',
	primaryKey: 'sku',
	columns: ['sku', 'active'],
});

export async function classModelContract(database: DatabaseSession): Promise<void> {
	const row: ModelAttributes<Note> = {
		id: 1,
		category_id: null,
		body: 'typed',
		pinned: false,
		created_at: new Date(),
	};

	const notes = database.model(Note);

	await DB.run(database, async () => {
		const rows: Note[] = await Note.query().where({ pinned: true }).get();

		const result: Note | null = await Note.find(1);

		const label: string = (await Note.findOrFail(1)).upperBody();

		const loaded: Note[] = await Note.with('category').get();

		const created: Note = await DB.transaction(() => Note.create({ body: 'typed' }));

		const first: Note | null = await Note.firstWhere({ category_id: null });

		const all: Note[] = await Note.all();

		const pending: Note = await Note.firstOrNew({ body: 'draft' }, { pinned: false });

		const stored: Note = await Note.firstOrCreate({ body: 'draft' }, { category_id: null });

		const updated: Note = await Note.updateOrCreate({ body: 'draft' }, { pinned: true });

		const summary = await Note.query()
			.withSum('category', 'id')
			.withAvg('category', 'id', 'average')
			.withExists('category')
			.withCount('category')
			.sole();

		const total: number | string | null = summary.get('category_sum_id');

		const average: number | string | null = summary.toObject().average;

		const present: boolean = summary.data.category_exists;

		const count: number = summary.get('category_count');

		// @ts-expect-error a related aggregate must select a declared field
		Note.query().withSum('category', 'unknown_column');
		// @ts-expect-error exact decimals can be returned as text
		const unsafe: number | null = summary.get('average');

		void [total, average, present, count, unsafe];
		const counted = await Note.withCount('category', 'categories').first();

		const categories: number | undefined = counted?.data.categories;

		const relatedNotes: Note[] = await Note.whereHas('category', (query) =>
			query.where({ name: 'catalog' }),
		).get();

		const found: boolean = await Note.exists();

		const inserted: number = await Note.insertMany([{ body: 'typed', category_id: null }]);

		const archived: Note[] = await Note.onlyTrashed().get();

		const withArchived: Note[] = await Note.withTrashed().get();

		const keyed: CatalogItem | null = await CatalogItem.find('SKU-1');

		const rawItem = await DB.table(catalogItems).where({ active: true }).findById('SKU-1');

		const sku: string | undefined = rawItem?.sku;

		const readOnly = await DB.transaction(() => CatalogItem.find('SKU-1'), {
			isolation: 'repeatable read',
			readOnly: true,
		});

		// @ts-expect-error A number primary key cannot be queried with a string.
		await Note.find('1');
		// @ts-expect-error Writes retain the concrete field types.
		await Note.create({ body: 42 });
		// @ts-expect-error Plain JSON objects are not query operators.
		Note.where({ id: { gt: 1 } });
		// @ts-expect-error Only declared relationships may be eager loaded.
		Note.with('categry');
		// @ts-expect-error A model class does not expose a repository.
		Note.repository();
		// @ts-expect-error First-or-create preserves value types.
		await Note.firstOrCreate({ body: 'draft' }, { pinned: 1 });
		// @ts-expect-error Static all() only takes zero arguments.
		await Note.all({ onlyTrashed: true });
		// @ts-expect-error Static firstWhere() only accepts the filter.
		await Note.firstWhere({ body: 'typed' }, { orderBy: { id: 'desc' } });
		// @ts-expect-error Static matching rejects operators, including explicit equality.
		await Note.firstOrNew({ id: op({ eq: 1 }) });
		// @ts-expect-error Static matching rejects operators on nullable fields.
		await Note.firstOrCreate({ category_id: op({ isNull: true }) });
		// @ts-expect-error Static matching rejects operators on string fields.
		await Note.updateOrCreate({ body: op({ ilike: 'ty%' }) });
		// @ts-expect-error Batch insertion preserves field nullability and scalar types.
		await Note.insertMany([{ body: null }]);
		// @ts-expect-error A relation count requires a declared relation.
		Note.withCount('categry');
		// @ts-expect-error Relation constraints preserve the related row's field types.
		Note.whereHas('category', (query) => query.where({ name: 42 }));
		// @ts-expect-error A custom string primary key rejects numbers.
		await CatalogItem.find(1);
		// @ts-expect-error Raw table lookups use the declared primary key.
		await DB.table(catalogItems).findById(1);
		// @ts-expect-error Raw table predicates use the raw row's declared field types.
		DB.table(catalogItems).where({ active: 'true' });
		// @ts-expect-error Transaction isolation is one of PostgreSQL's supported levels.
		await DB.transaction(() => undefined, { isolation: 'snapshot' });
		void [
			rows,
			result,
			label,
			all,
			loaded,
			created,
			first,
			pending,
			stored,
			updated,
			categories,
			relatedNotes,
			found,
			inserted,
			archived,
			withArchived,
			keyed,
			sku,
			readOnly,
		];
	});

	const note: Note = await notes.create({ body: row.body });

	const upper: string = note.upperBody();

	const category: Category | null = await note.category().first();

	const related: Note[] = category ? await category.notes().get() : [];

	const ordered: Note[] = category
		? await category.notes().where({ body: 'typed' }).orderBy({ column: 'id' }).limit(1).get()
		: [];

	const awaited: Note[] = category ? await category.notes() : [];

	const ownerLabel: string | undefined = (await note.category().first())?.label();

	if (category) {
		const child: Note = await category.notes().create({ body: 'related' });

		const upperChild: string = child.upperBody();

		// @ts-expect-error Relationship writes retain related field types.
		await category.notes().create({ body: 42 });
		// @ts-expect-error Unknown relationship write fields remain rejected.
		await category.notes().create({ missing: 'field' });
		void upperChild;
	}

	const selected = await notes.query().select('body').first();

	const body: string | undefined = selected?.body;

	// @ts-expect-error Declared model attributes reject the wrong scalar type.
	const wrong: ModelAttributes<Note> = { ...row, body: 42 };

	// @ts-expect-error Boolean fields are PostgreSQL booleans, not numeric flags.
	const numericFlag: ModelAttributes<Note> = { ...row, pinned: 1 };

	const pinned: boolean = note.get('pinned');

	// @ts-expect-error Boolean field writes reject numeric flags.
	await notes.create({ body: 'typed', pinned: 0 });
	// @ts-expect-error Boolean field filters reject numeric flags.
	await notes.where({ pinned: 1 }).get();
	// @ts-expect-error Model writes retain inferred field types.
	await notes.create({ body: 42 });
	// @ts-expect-error Model queries retain inferred field types.
	await notes.where({ body: 42 }).get();
	// @ts-expect-error Primary keys retain the field's number type.
	await notes.find('wrong');
	// @ts-expect-error Unknown write fields remain rejected.
	await notes.create({ missing: 'field' });
	// @ts-expect-error Unknown read fields remain rejected.
	note.get('missing');
	const loadedCategory: Category | null | undefined = note.loaded('category');

	const inferredNotes: Note[] = await notes
		.whereHas('category', (query) => query.where({ name: 'catalog' }))
		.get();

	const partialNote: ModelQueryResult<Note, 'category_count'> | null = await notes
		.query()
		.withCount('category')
		.first();

	const count: number | undefined = partialNote?.data.category_count;

	const directBody: string = note.data.body;

	await notes.where({ id: op({ in: [1, 2] }) });
	// @ts-expect-error Only the class's declared relationships can be loaded.
	notes.with('categry');
	// @ts-expect-error A loaded relation name is checked even before the relation is fetched.
	note.loaded('categry');
	// @ts-expect-error Ordinary object values do not construct query comparisons.
	notes.where({ id: { gt: 1 } });
	// @ts-expect-error Ordinary arrays do not construct membership filters.
	notes.where({ id: [1, 2] });
	// @ts-expect-error An explicit comparison must name a valid operator.
	op({ arbitrary: 1 });
	// @ts-expect-error Membership comparisons are incompatible with scalar identifiers.
	notes.find(op({ in: [1] }));
	void [loadedCategory, inferredNotes, count, directBody];

	void [upper, related, ordered, awaited, ownerLabel, body, wrong, numericFlag, pinned];
}
