/** Compiled against source and packed public declarations; never executed. */
import type {
	BaseRepository,
	NumericAggregateValue,
	ScalarAggregateValue,
} from '@getstrata/core/database/baseRepository';

type Row = { id: number; quantity: number; decimal: string; label: string; recorded_at: Date };

export async function aggregateValueContracts(repository: BaseRepository<Row, 'id'>) {
	const count: number = await repository.count();

	const total: NumericAggregateValue = await repository.sum('decimal');

	const average: NumericAggregateValue = await repository.avg('decimal');

	const first: ScalarAggregateValue = await repository.min('recorded_at');

	const last: ScalarAggregateValue = await repository.max('label');

	const grouped: Array<{ value: string | null; sum: string | null }> = await repository.sumBy(
		'label',
		'decimal',
	);

	void [count, total, average, first, last, grouped];
	// @ts-expect-error Decimal and very large integer totals need explicit precision handling.
	const rounded: number = await repository.sum('decimal');

	// @ts-expect-error Decimal averages cannot promise native floating-point numbers.
	const roundedAverage: number = await repository.avg('decimal');

	// @ts-expect-error Extrema can preserve text/timestamp domains.
	const numericDate: number = await repository.min('recorded_at');

	void [rounded, roundedAverage, numericDate];
}
