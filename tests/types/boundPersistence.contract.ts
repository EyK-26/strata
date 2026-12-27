import { createDatabaseBindings } from '#core/database/bindings';
/** Compile-only exact bound persistence contracts; never executed. */
import type { ModelBinding, ModelState, TableBinding } from '#core/database/definitions';
import { defineModel, field, Model } from '#core/database/model';
import type { DatabaseSession, TransactionSession } from '#core/database/session';
import { defineTable } from '#core/database/table';

type NoteRow = { id: number; title: string };

class Note extends defineModel({
	table: 'notes',
	fields: { id: field.number(), title: field.string() },
}) {
	static $fillable = ['title'];

	#memo: string;
	constructor(state: ModelState<NoteRow>, binding: ModelBinding<NoteRow, 'id'>) {
		super(state, binding);
		this.#memo = 'new';
	}
	memo(): string {
		return this.#memo;
	}
}

class OtherNote extends Model<NoteRow, 'id'> {
	#other = true;
	other(): boolean {
		return this.#other;
	}
}

const table = defineTable<NoteRow, 'id'>({
	name: 'notes',
	primaryKey: 'id',
	columns: ['id', 'title'],
});

export function boundPersistenceContracts(
	db: DatabaseSession,
	tx: TransactionSession,
	source: Note,
	foreign: OtherNote,
	binding: TableBinding<NoteRow, 'id'>,
) {
	const declarations = createDatabaseBindings({
		default: 'main',
		models: [Note],
		connections: { main: { url: 'postgres://strata@127.0.0.1:1/unopened_test' } },
	});

	const readRows: Promise<NoteRow[]> = db.table(table).get();

	const selectedRow: Promise<NoteRow | null> = tx.table(table).findById(1);

	const entity: Note = tx.model(Note).bind(source);

	const found: Promise<Note | null> = db.model(Note).find(1);

	const run: Promise<string> = binding.run(() => source.memo());

	const projection: Promise<Pick<NoteRow, 'title'> | null> = db
		.model(Note)
		.query()
		.select('title')
		.first();

	void projection.then((row) => {
		if (!row) {
			return;
		}

		// @ts-expect-error Projected rows never carry mutable entity authority.
		row.save();
		// @ts-expect-error A projection cannot accidentally recover omitted row fields.
		row.id;
	});
	// @ts-expect-error A key must match the declared row primary key type.
	db.model(Note).find('1');
	// @ts-expect-error Nominally distinct entity subclasses cannot be rebound as Note.
	tx.model(Note).bind(foreign);
	// @ts-expect-error Table queries reject keys whose type differs from the declared primary key.
	tx.table(table).findById('1');
	// @ts-expect-error Model classes are distinct from table metadata.
	db.table(Note);
	// @ts-expect-error A bare entity subclass lacks the table declaration required by static queries.
	OtherNote.find(1);
	// @ts-expect-error A transaction cannot select a different pool.
	tx.connection('other');
	// @ts-expect-error The supplied table session authority is readonly.
	binding.session = tx;
	void [declarations, readRows, selectedRow, entity, found, run, projection];
}

export function establishedTenantContract(
	established: import('#bootstrap/persistenceContracts').EstablishedRequest,
) {
	const tenant: import('#core/tenant/tenantContext').TenantContext = established.tenant;

	const id: number = established.tenant.id;

	const slug: string = established.tenant.slug;

	// @ts-expect-error Successfully established HTTP metadata never has a null tenant.
	const missing: typeof established.tenant = null;

	// @ts-expect-error A tenant cannot be omitted from a public established request.
	const omitted: typeof established.tenant = undefined;

	void [tenant, id, slug, missing, omitted];
}
