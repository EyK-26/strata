import type { ModelQuery } from './modelQuery.ts';
import type { TableQuery } from './tableQuery.ts';

type RawModelQuery = TableQuery<Record<string, unknown>, 'id'>;

type ReadPlan = <M extends object, C extends string, V extends object>(
	query: ModelQuery<M, C, V>,
) => RawModelQuery;

let read: ReadPlan;

/** ModelQuery's static initializer installs the accessor to its private table query. */
function installTablePlan(installed: ReadPlan): void {
	read = installed;
}

/** The table query a model query builds on. */
function tablePlan<M extends object, C extends string, V extends object>(
	query: ModelQuery<M, C, V>,
): RawModelQuery {
	return read(query);
}

export type { RawModelQuery };
export { installTablePlan, tablePlan };
