import { QueryInputError } from '@getstrata/core/database/errors';

import { snapshotQueryPlan } from './queryPlanSnapshot.ts';
import type { DatabaseScalar, QueryOperator } from './types.ts';

declare const operandsType: unique symbol;

const operandsByExpression = new WeakMap<object, QueryOperator>();

class QueryExpression<TOperands extends QueryOperator = QueryOperator> {
	declare readonly [operandsType]: TOperands;

	constructor(operands: TOperands) {
		operandsByExpression.set(this, snapshotQueryPlan(operands));
		Object.freeze(this);
	}
}

type NonEmptyOperator = {
	[K in keyof QueryOperator]-?: Required<Pick<QueryOperator, K>>;
}[keyof QueryOperator];

/** Construct an explicit comparison. Ordinary data never acquires expression identity. */
function op<const TOperands extends QueryOperator & NonEmptyOperator>(
	operands: TOperands & Record<Exclude<keyof TOperands, keyof QueryOperator>, never>,
): QueryExpression<TOperands> {
	if (operands === null || typeof operands !== 'object' || Array.isArray(operands)) {
		throw new QueryInputError('Query operators require an object with at least one comparison.');
	}

	const prototype = Object.getPrototypeOf(operands);

	if (prototype !== Object.prototype && prototype !== null) {
		throw new QueryInputError('Query operators require a plain object.');
	}

	return new QueryExpression(operands);
}

function queryOperands(value: unknown): QueryOperator | undefined {
	return typeof value === 'object' && value !== null ? operandsByExpression.get(value) : undefined;
}

/** An expression loses its identity in structuredClone and would be stored as empty JSON. */
export function assertWriteData(values: object): void {
	let visited: Set<object> | undefined;

	function visit(value: object) {
		if (operandsByExpression.has(value)) {
			throw new QueryInputError('Query expressions cannot be used as write values.');
		}

		for (const item of Object.values(value)) {
			if (
				item === null ||
				typeof item !== 'object' ||
				item instanceof Date ||
				item instanceof ArrayBuffer ||
				ArrayBuffer.isView(item)
			) {
				continue;
			}

			visited ??= new Set();

			if (!visited.has(item)) {
				visited.add(item);
				visit(item);
			}
		}
	}

	visit(values);
}

function isDatabaseScalar(value: unknown): value is DatabaseScalar {
	return (
		value === null ||
		typeof value === 'boolean' ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'bigint' ||
		value instanceof Date
	);
}

function assertIdentifierValue(value: unknown): asserts value is Exclude<DatabaseScalar, null> {
	if (value === null || !isDatabaseScalar(value)) {
		throw new QueryInputError('Record identifiers must be a non-null scalar value.');
	}
}

/** Internal key lookups and explicit whereIn helpers validate their erased value types. */
function membership(values: readonly unknown[], negated = false): QueryExpression {
	if (!Array.isArray(values)) {
		throw new QueryInputError('Membership filters require an array.');
	}

	const members = Array.from(values, (value) => {
		if (!isDatabaseScalar(value)) {
			throw new QueryInputError('Membership filters require scalar values.');
		}

		return value;
	});

	return negated ? op({ notIn: members }) : op({ in: members });
}

/** Escape a literal for use inside an explicit LIKE or ILIKE pattern. */
function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, '\\$&');
}

export type { QueryExpression };
export { assertIdentifierValue, escapeLike, isDatabaseScalar, membership, op, queryOperands };
