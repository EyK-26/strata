/** Compile-only exact bound persistence contracts; never executed. */

import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import {
	defineModel,
	type ModelBinding,
	type ModelState,
	type TableBinding,
} from '@getstrata/core/database/definitions';
import { Model } from '@getstrata/core/database/model';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';

type NoteRow = { id: number; title: string };

class Note extends Model<NoteRow, 'id'> {
	#memo: string;
	constructor(state: ModelState<NoteRow>, binding: ModelBinding<NoteRow, 'id'>, source?: Note) {
		super(state, binding);
		this.#memo = source ? source.#memo : 'new';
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

const note = defineModel<NoteRow, 'id', Note, readonly []>({
	name: 'Note',
	table,
	dependencies: [],
	attributes: { fillable: ['title'] },
	construct: (state, binding, source) => new Note(state, binding, source),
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
		models: [note],
		connections: { main: { url: 'postgres://strata@127.0.0.1:1/unopened_test' } },
	});

	const readRows: Promise<NoteRow[]> = db.table(table).get();

	const selectedRow: Promise<NoteRow | null> = tx.table(table).findById(1);

	const entity: Note = tx.model(note).bind(source);

	const found: Promise<Note | null> = db.model(note).find(1);

	const run: Promise<string> = binding.run(() => source.memo());

	const projection: Promise<Pick<NoteRow, 'title'> | null> = db
		.model(note)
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
	db.model(note).find('1');
	// @ts-expect-error Nominally distinct entity subclasses cannot be rebound as Note.
	tx.model(note).bind(foreign);
	// @ts-expect-error Table queries reject keys whose type differs from the declared primary key.
	tx.table(table).findById('1');
	// @ts-expect-error Model classes are distinct from table metadata.
	db.table(note);
	// @ts-expect-error A bare entity subclass lacks the table declaration required by static queries.
	Note.find(1);
	// @ts-expect-error A transaction cannot select a different pool.
	tx.connection('other');
	// @ts-expect-error The supplied table session authority is readonly.
	binding.session = tx;
	defineModel<NoteRow, 'id', Note, readonly []>({
		name: 'AsyncNote',
		table,
		dependencies: [],
		attributes: {},
		// @ts-expect-error Entity constructors construct synchronously.
		construct: async (state, selected) => new Note(state, selected),
	});
	void [declarations, readRows, selectedRow, entity, found, run, projection];
}

export function establishedTenantContract(
	established: import('@getstrata/bootstrap/persistenceContracts').EstablishedRequest,
) {
	const tenant: import('@getstrata/core/tenant/tenantContext').TenantContext = established.tenant;

	const id: number = established.tenant.id;

	const slug: string = established.tenant.slug;

	// @ts-expect-error Successfully established HTTP metadata never has a null tenant.
	const missing: typeof established.tenant = null;

	// @ts-expect-error A tenant cannot be omitted from a public established request.
	const omitted: typeof established.tenant = undefined;

	void [tenant, id, slug, missing, omitted];
}
