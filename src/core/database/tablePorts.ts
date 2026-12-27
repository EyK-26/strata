import type { TableBinding } from './definitions.ts';
import { getBindingPorts } from './ormInternal';
import { assertWriteData } from './queryExpression.ts';
import type { RelationWindow } from './querySelect.ts';
import type { QueryOptions, QueryWhere } from './types.ts';

export type ErrorFactory<TValue> = (value: TValue) => Error;

/**
 * Equality or explicit comparison filter over key columns whose values
 * come from ids, cursors or loaded rows (`TEntity[K]`, `TParent[LocalKey]`, pivot keys).
 * QueryFilterValue cannot be related to arbitrary entity column types, but the where
 * compiler admits the corresponding values before binding, so this only re-labels
 * the plan. It is the one place key-sourced filters enter the typed QueryWhere contract.
 */
export function keyWhere<TTarget>(filter: Readonly<Record<string, unknown>>): QueryWhere<TTarget> {
	return filter as QueryWhere<TTarget>;
}

/**
 * A shallow plain copy of a row, typed open to string-keyed reads and writes for the
 * metadata columns and eager aliases a query adds beside the entity's own columns.
 */
export function openRow<TRow extends object>(row: TRow): TRow & Record<string, unknown> {
	const open: Record<string, unknown> = {};

	return { ...open, ...row };
}

// Enumerable symbol metadata survives query option spreading while
// keeping this execution detail out of the public QueryOptions contract.
export const RELATION_WINDOW = Symbol('relationWindow');

export type RelationWindowOptions<TEntity extends object> = QueryOptions<TEntity> & {
	[RELATION_WINDOW]?: RelationWindow;
};

export function sealWrite<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	values: Partial<R>,
): Partial<R> {
	assertWriteData(values);

	return binding.table.cipher?.seal(values) ?? values;
}

export function openStored<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	row: R,
): R {
	return binding.table.cipher?.open(row) ?? row;
}

export function assertRelatedTable<
	R extends object,
	K extends keyof R & string,
	A extends object,
	B extends keyof A & string,
>(owner: TableBinding<R, K>, related: TableBinding<A, B>): void {
	getBindingPorts(owner).assertActive();
	getBindingPorts(related).assertActive();

	if (owner.session !== related.session) {
		throw new TypeError('Related tables must belong to the exact same live session.');
	}
}
