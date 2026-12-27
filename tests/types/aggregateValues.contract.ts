import type { TableQuery } from '#core/database/tableQuery';
/** Compiled against source and packed public declarations; never executed. */
import type { NumericAggregateValue, ScalarAggregateValue } from '#core/database/types';

type Row = { id: number; quantity: number; decimal: string; label: string; recorded_at: Date };

export async function aggregateValueContracts(records: TableQuery<Row, 'id'>) {
	const count: number = await records.count();

	const total: NumericAggregateValue = await records.sum('decimal');

	const average: NumericAggregateValue | null = await records.avg('decimal');

	const first: ScalarAggregateValue | null = await records.min('recorded_at');

	const last: ScalarAggregateValue | null = await records.max('label');

	void [count, total, average, first, last];
	// @ts-expect-error Decimal and very large integer totals need explicit precision handling.
	const rounded: number = await records.sum('decimal');

	// @ts-expect-error Decimal averages cannot promise native floating-point numbers.
	const roundedAverage: number = await records.avg('decimal');

	// @ts-expect-error Extrema can preserve text/timestamp domains.
	const numericDate: number = await records.min('recorded_at');

	void [rounded, roundedAverage, numericDate];
}
