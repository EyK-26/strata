/** Compiled against source and packed declarations; not executed. */
import { applyCasts, dehydrateValue } from '#core/database/modelAttributes';
import { defineModel, field } from '#core/database/modelAuthoring';
import type { DatabaseSession } from '#core/database/session';

type Attributes = Record<string, unknown>;

class Entity extends defineModel({
	table: 'async_cast_contract',
	fields: { id: field.number(), name: field.string() },
}) {
	static $guarded = [];
}

export async function asyncWriteCastContracts(database: DatabaseSession): Promise<void> {
	const values = { password: 'plain' };

	const hydrated: Attributes = applyCasts(values, { password: 'hashed' }, 'hydrate');

	const textJson: Attributes = applyCasts(
		{ value: '"text JSON"' },
		{ value: 'json-text' },
		'hydrate',
	);

	const pending: Promise<Attributes> = applyCasts(values, { password: 'hashed' }, 'dehydrate');

	const written: Attributes = await pending;

	const hash: Promise<unknown> = dehydrateValue('plain', 'hashed');

	// @ts-expect-error Write casting must finish before a record is used.
	const early: Attributes = applyCasts(values, { password: 'hashed' }, 'dehydrate');

	// @ts-expect-error A password hash is asynchronous.
	const earlyHash: string = dehydrateValue('plain', 'hashed');

	await database.model(Entity).create({ name: 'sync' });
	void [hydrated, textJson, written, hash, early, earlyHash];
}
