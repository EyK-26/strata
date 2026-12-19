/** Compiled against source and packed public declarations; never executed. */
import type { BaseRepository } from '@getstrata/core/database/baseRepository';
import type { BoundModel } from '@getstrata/core/database/definitions';
import type { Model } from '@getstrata/core/database/model';
import { op } from '@getstrata/core/database/model';
import type { Blueprint, FullTextIndexOptions } from '@getstrata/core/database/schema';
import type { FullTextOptions, ModelWhere, QuerySelectItem } from '@getstrata/core/database/types';

type Row = { id: number; title: string; body: string | null; active: boolean };

export function fullTextContracts(
	schema: Blueprint,
	repository: BaseRepository<Row, 'id'>,
	model: BoundModel<Row, 'id', Model<Row, 'id'>>,
) {
	const index: FullTextIndexOptions = {
		name: 'document_search',
		config: 'simple',
		concurrently: true,
	};

	const options: FullTextOptions = { config: 'pg_catalog.english' };

	schema.fullText(['title', 'body'] as const, index);
	schema.fullText('body', 'body_search');
	repository
		.query()
		.whereFullText(['title', 'body'] as const, 'query', options)
		.orWhereFullText('title', 'other');
	model.query().whereFullText('body', 'query', options).orWhereFullText('title', 'other');
	model
		.query()
		.where((where) =>
			where.whereFullText(['title', 'body'], 'query').orWhereFullText('title', 'other'),
		);
	const where: ModelWhere<Row> = { body: op({ tsMatch: { query: 'running', config: 'simple' } }) };

	const rank: QuerySelectItem = {
		kind: 'tsRank',
		table: 'documents',
		column: 'vector',
		query: 'running',
		config: 'simple',
		as: 'rank',
	};

	void [where, rank];
	// @ts-expect-error Full text queries only accept textual columns.
	repository.query().whereFullText('id', 'query');
	// @ts-expect-error Full text model queries keep their declared keys.
	model.query().whereFullText('missing', 'query');
	// @ts-expect-error Nullable text is accepted; booleans are not text.
	model.query().orWhereFullText('active', 'query');
	// @ts-expect-error Nested builders retain the model's column types.
	model.query().where((where) => where.whereFullText('id', 'query'));
	// @ts-expect-error Search terms are strings.
	repository.query().whereFullText('body', 3);
	// @ts-expect-error Schema columns must be identifiers, not numeric positions.
	schema.fullText([3]);
	// @ts-expect-error Configurations are names, not option objects.
	schema.fullText('body', { config: {} });
	// @ts-expect-error Concurrent builds are explicit booleans.
	schema.fullText('body', { concurrently: 'yes' });
	// @ts-expect-error There is no raw SQL search mode.
	model.query().whereFullText('body', 'query', { raw: true });
}
