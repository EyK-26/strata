import { type FullTextColumn, type FullTextOptions, fullTextSearch } from './fullText.ts';
import { assertDefinedWhere } from './queryWhere.ts';
import type { QueryWhere } from './types.ts';

type ExistsClause = {
	sql: string;
	params: readonly unknown[];
	not?: boolean;
};

type WhereNode<TEntity extends object> =
	| { kind: 'and' | 'or'; where: QueryWhere<TEntity> }
	| { kind: 'and' | 'or'; group: WhereNode<TEntity>[] }
	| { kind: 'and' | 'or'; exists: ExistsClause }
	| { kind: 'and' | 'or'; fullText: { columns: string[]; query: string; config: string } }
	| {
			kind: 'and' | 'or';
			compareRow: {
				columns: readonly string[];
				operator: 'lt' | 'gt';
				values: readonly unknown[];
			};
	  };

/** The columns the predicates read; a correlated subquery reads its own. */
export function filteredColumns<TEntity extends object>(
	nodes: readonly WhereNode<TEntity>[],
): string[] {
	return nodes.flatMap((node): readonly string[] => {
		if ('group' in node) {
			return filteredColumns(node.group);
		}

		if ('where' in node) {
			return Object.keys(node.where);
		}

		if ('exists' in node) {
			return [];
		}

		return 'fullText' in node ? node.fullText.columns : node.compareRow.columns;
	});
}

/** Conditions from a callback are one parenthesised group. */
type WhereGroup<TEntity extends object, TWhere extends QueryWhere<TEntity>> = (
	builder: WhereBuilder<TEntity, TWhere>,
) => void;

class WhereBuilder<
	TEntity extends object,
	TWhere extends QueryWhere<TEntity> = QueryWhere<TEntity>,
> {
	readonly nodes: WhereNode<TEntity>[] = [];

	where(input: TWhere | WhereGroup<TEntity, TWhere>): this {
		return this.push('and', input);
	}

	whereFullText(
		columns: FullTextColumn<TEntity> | readonly FullTextColumn<TEntity>[],
		query: string,
		options: FullTextOptions = {},
	): this {
		this.nodes.push({
			kind: 'and',
			fullText: fullTextSearch(columns, query, options),
		});

		return this;
	}

	orWhereFullText(
		columns: FullTextColumn<TEntity> | readonly FullTextColumn<TEntity>[],
		query: string,
		options: FullTextOptions = {},
	): this {
		this.nodes.push({
			kind: 'or',
			fullText: fullTextSearch(columns, query, options),
		});

		return this;
	}

	orWhere(input: TWhere | WhereGroup<TEntity, TWhere>): this {
		return this.push('or', input);
	}

	private push(kind: 'and' | 'or', input: TWhere | WhereGroup<TEntity, TWhere>): this {
		if (typeof input !== 'function') {
			assertDefinedWhere(input);
			this.nodes.push({ kind, where: input });

			return this;
		}

		const nested = new WhereBuilder<TEntity, TWhere>();

		input(nested);

		if (nested.nodes.length > 0) {
			this.nodes.push({ kind, group: nested.nodes });
		}

		return this;
	}
}

export type { WhereNode };
export { WhereBuilder };
