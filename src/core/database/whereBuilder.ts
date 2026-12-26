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

class WhereBuilder<
	TEntity extends object,
	TWhere extends QueryWhere<TEntity> = QueryWhere<TEntity>,
> {
	readonly nodes: WhereNode<TEntity>[] = [];

	where(where: TWhere): this {
		assertDefinedWhere(where);
		this.nodes.push({ kind: 'and', where });

		return this;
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

	orWhere(where: TWhere): this {
		assertDefinedWhere(where);
		this.nodes.push({ kind: 'or', where });

		return this;
	}

	whereGroup(fn: (builder: WhereBuilder<TEntity, TWhere>) => void): this {
		const nested = new WhereBuilder<TEntity, TWhere>();

		fn(nested);

		if (nested.nodes.length > 0) {
			this.nodes.push({ kind: 'and', group: nested.nodes });
		}

		return this;
	}

	orWhereGroup(fn: (builder: WhereBuilder<TEntity, TWhere>) => void): this {
		const nested = new WhereBuilder<TEntity, TWhere>();

		fn(nested);

		if (nested.nodes.length > 0) {
			this.nodes.push({ kind: 'or', group: nested.nodes });
		}

		return this;
	}
}

export type { WhereNode };
export { WhereBuilder };
