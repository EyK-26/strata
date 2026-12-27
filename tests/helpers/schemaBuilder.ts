import { Schema } from '#core/database/schema/schema';

/** A builder over one database whose statements run on `commit()`. */
export function createSchemaBuilder(
	db: Parameters<ReturnType<typeof Schema.builder>['execute']>[0],
) {
	const builder = Schema.builder();

	return Object.assign(builder, {
		async commit(): Promise<void> {
			await builder.execute(db);
		},
	});
}
