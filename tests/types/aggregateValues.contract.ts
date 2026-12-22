import type { TableQuery } from '@getstrata/core/database/tableQuery';
/** Compiled against source and packed public declarations; never executed. */
import type { NumericAggregateValue, ScalarAggregateValue } from '@getstrata/core/database/types';

type Row = { id: number; quantity: number; decimal: string; label: string; recorded_at: Date };

export async function aggregateValueContracts(records: TableQuery<Row, 'id'>) {
	const count: number = await records.count();

	const total: NumericAggregateValue = await records.sum('decimal');

	const average: NumericAggregateValue = await records.avg('decimal');

	const first: ScalarAggregateValue = await records.min('recorded_at');

	const last: ScalarAggregateValue = await records.max('label');

	const grouped: Array<{ value: string | null; sum: string | null }> = await records.sumBy(
		'label',
		'decimal',
	);

	void [count, total, average, first, last, grouped];
	// @ts-expect-error Decimal and very large integer totals need explicit precision handling.
	const rounded: number = await records.sum('decimal');

	// @ts-expect-error Decimal averages cannot promise native floating-point numbers.
	const roundedAverage: number = await records.avg('decimal');

	// @ts-expect-error Extrema can preserve text/timestamp domains.
	const numericDate: number = await records.min('recorded_at');

	void [rounded, roundedAverage, numericDate];
}
