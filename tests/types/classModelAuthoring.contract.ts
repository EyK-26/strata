/** Compiled against source and packed declarations; never executed. */
import {
	DB,
	defineModel,
	field,
	type ModelAttributes,
	type ModelQueryResult,
	op,
} from '@getstrata/core/database/model';
import type { DatabaseSession } from '@getstrata/core/database/session';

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
		void [rows, result, label, loaded, created];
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
