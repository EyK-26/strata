import { capQueryLimit } from './queryClauses.ts';
import type { QueryOptions } from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

const NESTED = Symbol('nestedRelation');

type RelationPlan<R extends object> = QueryOptions<R> & {
	[NESTED]?: { aliases: readonly string[]; attach: (rows: R[]) => Promise<R[]> };
};

/** Keep every OR inside its source predicate, then intersect with the owner's key restriction. */
function conditions<R extends object>({ where, whereNodes }: QueryOptions<R>): WhereNode<R>[] {
	const group: WhereNode<R>[] = [];

	if (where && Object.keys(where).length) {
		group.push({ kind: 'and', where });
	}

	if (whereNodes) {
		group.push(...whereNodes);
	}

	return group.length ? [{ kind: 'and', group }] : [];
}

export function relationPlan<R extends object>(
	target: QueryOptions<R>,
	options: QueryOptions<R>,
	nested?: RelationPlan<R>[typeof NESTED],
): RelationPlan<R> {
	const result: RelationPlan<R> = { whereNodes: [...conditions(target), ...conditions(options)] };

	for (const source of [target, options]) {
		if (source.select || source.groupBy || source.having) {
			throw new TypeError(
				'Relationships require complete rows without projections, grouping or HAVING.',
			);
		}

		// An explicit bound can further restrict a scoped query, never widen it.
		if (source.limit !== undefined) {
			result.limit = capQueryLimit(result.limit, source.limit);
		}

		if (source.joins) {
			result.joins = [...(result.joins ?? []), ...source.joins];
		}

		for (const key of ['orderBy', 'offset', 'lock', 'onlyTrashed', 'withTrashed'] as const) {
			if (source[key] === undefined) {
				continue;
			}

			if (result[key] !== undefined && result[key] !== source[key]) {
				throw new TypeError(
					`Specify relationship ${key} on either the related query or its options.`,
				);
			}

			Object.assign(result, { [key]: source[key] });
		}
	}

	if (nested) {
		result[NESTED] = nested;
	}

	return result;
}

export function attachNested<R extends object>(plan: RelationPlan<R>, rows: R[]) {
	return plan[NESTED]?.attach(rows) ?? rows;
}

export function assertRelationOwnerAlias<R extends object>(plan: RelationPlan<R>, alias: string) {
	if (plan[NESTED]?.aliases.includes(alias)) {
		throw new TypeError(`Reserved eager relation alias: ${alias}`);
	}
}
