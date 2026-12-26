const DATABASE_POOL_ACQUISITION_BUCKETS_SECONDS = [
	0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

const DATABASE_POOL_ACQUISITION_OUTCOMES = [
	'acquired',
	'failed',
	'aborted',
	'timed_out',
	'closed',
] as const;

type PoolAcquisitionOutcome = (typeof DATABASE_POOL_ACQUISITION_OUTCOMES)[number];

interface PoolAcquisitionHistogram {
	readonly outcome: PoolAcquisitionOutcome;
	readonly count: number;
	readonly sumSeconds: number;
	readonly buckets: readonly number[];
}

interface DatabasePoolSnapshot {
	readonly inflight: number;
	readonly waiting: number;
	readonly nativeUnsettled: number;
	readonly acquisitions: readonly PoolAcquisitionHistogram[];
}

interface NamedDatabasePoolSnapshot extends DatabasePoolSnapshot {
	readonly connection: string;
}

interface DatabasePoolMetrics {
	snapshot(): readonly NamedDatabasePoolSnapshot[];
}

function poolLabel(value: string): string {
	return value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"');
}

function renderDatabasePoolMetrics(snapshots: readonly NamedDatabasePoolSnapshot[]): string {
	const name = 'strata_database_pool_acquisition_duration_seconds';

	const lines = [
		'# HELP strata_database_pool_collector_success Whether pool observation succeeded.',
		'# TYPE strata_database_pool_collector_success gauge',
		'strata_database_pool_collector_success 1',
		'# HELP strata_database_pool_inflight Reservations without disposal acknowledgement.',
		'# TYPE strata_database_pool_inflight gauge',
		'# HELP strata_database_pool_waiting Framework acquisitions awaiting a result.',
		'# TYPE strata_database_pool_waiting gauge',
		'# HELP strata_database_pool_native_unsettled Native reserve calls awaiting settlement.',
		'# TYPE strata_database_pool_native_unsettled gauge',
		`# HELP ${name} Framework checkout duration, including native pool wait and connection setup.`,
		`# TYPE ${name} histogram`,
	];

	const names = new Set<string>();

	for (const snapshot of snapshots) {
		if (
			typeof snapshot.connection !== 'string' ||
			!snapshot.connection.length ||
			names.has(snapshot.connection) ||
			![snapshot.inflight, snapshot.waiting, snapshot.nativeUnsettled].every(
				(value) => Number.isSafeInteger(value) && value >= 0,
			) ||
			snapshot.acquisitions.length !== DATABASE_POOL_ACQUISITION_OUTCOMES.length
		) {
			throw new TypeError('Invalid database pool metrics.');
		}

		names.add(snapshot.connection);
		const connection = poolLabel(snapshot.connection);

		lines.push(
			`strata_database_pool_inflight{connection="${connection}"} ${snapshot.inflight}`,
			`strata_database_pool_waiting{connection="${connection}"} ${snapshot.waiting}`,
			`strata_database_pool_native_unsettled{connection="${connection}"} ${snapshot.nativeUnsettled}`,
		);
		for (let i = 0; i < DATABASE_POOL_ACQUISITION_OUTCOMES.length; i++) {
			const histogram = snapshot.acquisitions[i];

			if (
				!histogram ||
				histogram.outcome !== DATABASE_POOL_ACQUISITION_OUTCOMES[i] ||
				!Number.isSafeInteger(histogram.count) ||
				histogram.count < 0 ||
				!Number.isFinite(histogram.sumSeconds) ||
				histogram.sumSeconds < 0 ||
				histogram.buckets.length !== DATABASE_POOL_ACQUISITION_BUCKETS_SECONDS.length
			) {
				throw new TypeError('Invalid database pool metrics.');
			}

			const labels = `connection="${connection}",outcome="${histogram.outcome}"`;

			let previous = 0;

			for (let index = 0; index < DATABASE_POOL_ACQUISITION_BUCKETS_SECONDS.length; index++) {
				const value = histogram.buckets[index];

				if (
					value === undefined ||
					!Number.isSafeInteger(value) ||
					value < previous ||
					value > histogram.count
				) {
					throw new TypeError('Invalid database pool metrics.');
				}

				previous = value;
				lines.push(
					`${name}_bucket{${labels},le="${DATABASE_POOL_ACQUISITION_BUCKETS_SECONDS[index]}"} ${value}`,
				);
			}

			lines.push(
				`${name}_bucket{${labels},le="+Inf"} ${histogram.count}`,
				`${name}_count{${labels}} ${histogram.count}`,
				`${name}_sum{${labels}} ${histogram.sumSeconds}`,
			);
		}
	}

	return `${lines.join('\n')}\n`;
}

export type { DatabasePoolMetrics, DatabasePoolSnapshot };
export {
	DATABASE_POOL_ACQUISITION_BUCKETS_SECONDS,
	DATABASE_POOL_ACQUISITION_OUTCOMES,
	renderDatabasePoolMetrics,
};
