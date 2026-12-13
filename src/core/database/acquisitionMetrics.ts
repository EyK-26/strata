const ACQUISITION_BUCKETS_SECONDS = [
	0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

const outcomes = ['acquired', 'failed', 'aborted'] as const;

type AcquisitionOutcome = (typeof outcomes)[number];

interface AcquisitionHistogram {
	outcome: AcquisitionOutcome;
	count: number;
	sumSeconds: number;
	buckets: readonly number[];
}

interface TransactionAcquisitionSnapshot {
	inflight: number;
	outcomes: readonly AcquisitionHistogram[];
}

const metricsBrand: unique symbol = Symbol('transaction acquisition metrics');

interface TransactionAcquisitionMetrics {
	readonly [metricsBrand]: true;
	snapshot(): TransactionAcquisitionSnapshot;
}

type MutableHistogram = Omit<AcquisitionHistogram, 'buckets'> & { buckets: number[] };

type State = { inflight: number; outcomes: MutableHistogram[] };

const states = new WeakMap<TransactionAcquisitionMetrics, State>();

function createTransactionAcquisitionMetrics(): TransactionAcquisitionMetrics {
	const state: State = {
		inflight: 0,
		outcomes: outcomes.map((outcome) => ({
			outcome,
			count: 0,
			sumSeconds: 0,
			buckets: ACQUISITION_BUCKETS_SECONDS.map(() => 0),
		})),
	};

	const metrics: TransactionAcquisitionMetrics = {
		[metricsBrand]: true,
		snapshot: () => ({
			inflight: state.inflight,
			outcomes: state.outcomes.map((histogram) => ({
				...histogram,
				buckets: [...histogram.buckets],
			})),
		}),
	};

	states.set(metrics, state);

	return metrics;
}

/** Internal native-reservation boundary, never a business/BEGIN/savepoint timer. */
async function observeTransactionAcquisition<T>(
	metrics: TransactionAcquisitionMetrics,
	acquire: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	const state = states.get(metrics);

	if (!state) {
		throw new TypeError(
			'Transaction acquisition metrics must be created by the framework factory.',
		);
	}

	const started = performance.now();

	state.inflight++;
	let outcome: AcquisitionOutcome = 'acquired';

	try {
		return await acquire();
	} catch (error) {
		outcome = signal?.aborted ? 'aborted' : 'failed';
		throw error;
	} finally {
		state.inflight--;
		const elapsed = Math.max(0, performance.now() - started) / 1000;

		// All outcomes are fixed; no caller-provided label, error or sample is retained.
		const histogram = state.outcomes[outcomes.indexOf(outcome)];

		if (histogram) {
			histogram.count++;
			histogram.sumSeconds += elapsed;
			for (let index = 0; index < ACQUISITION_BUCKETS_SECONDS.length; index++) {
				const bound = ACQUISITION_BUCKETS_SECONDS[index];

				if (bound !== undefined && elapsed <= bound) {
					histogram.buckets[index] = (histogram.buckets[index] ?? 0) + 1;
				}
			}
		}
	}
}

function renderTransactionAcquisitionMetrics(snapshot: TransactionAcquisitionSnapshot): string {
	const invalid = () => new TypeError('Invalid transaction acquisition metrics.');

	if (
		!Number.isSafeInteger(snapshot.inflight) ||
		snapshot.inflight < 0 ||
		snapshot.outcomes.length !== outcomes.length
	) {
		throw invalid();
	}

	const name = 'strata_database_transaction_acquisition_duration_seconds';

	const lines = [
		'# HELP strata_database_acquisition_collector_success Whether transaction acquisition observation succeeded.',
		'# TYPE strata_database_acquisition_collector_success gauge',
		'strata_database_acquisition_collector_success 1',
		'# HELP strata_database_transaction_acquisition_inflight Native transaction checkouts awaiting settlement in this process.',
		'# TYPE strata_database_transaction_acquisition_inflight gauge',
		`strata_database_transaction_acquisition_inflight ${snapshot.inflight}`,
		`# HELP ${name} Native checkout duration, including pool wait and connection establishment, for explicitly observed transactions.`,
		`# TYPE ${name} histogram`,
	];

	for (let i = 0; i < outcomes.length; i++) {
		const histogram = snapshot.outcomes[i];

		if (
			!histogram ||
			histogram.outcome !== outcomes[i] ||
			!Number.isSafeInteger(histogram.count) ||
			histogram.count < 0 ||
			!Number.isFinite(histogram.sumSeconds) ||
			histogram.sumSeconds < 0 ||
			histogram.buckets.length !== ACQUISITION_BUCKETS_SECONDS.length
		) {
			throw invalid();
		}

		let previous = 0;

		for (let index = 0; index < ACQUISITION_BUCKETS_SECONDS.length; index++) {
			const value = histogram.buckets[index];

			if (
				value === undefined ||
				!Number.isSafeInteger(value) ||
				value < previous ||
				value > histogram.count
			) {
				throw invalid();
			}

			previous = value;
			lines.push(
				`${name}_bucket{outcome="${histogram.outcome}",le="${ACQUISITION_BUCKETS_SECONDS[index]}"} ${value}`,
			);
		}

		lines.push(
			`${name}_bucket{outcome="${histogram.outcome}",le="+Inf"} ${histogram.count}`,
			`${name}_count{outcome="${histogram.outcome}"} ${histogram.count}`,
			`${name}_sum{outcome="${histogram.outcome}"} ${histogram.sumSeconds}`,
		);
	}

	return `${lines.join('\n')}\n`;
}

export type { TransactionAcquisitionMetrics, TransactionAcquisitionSnapshot };
export {
	createTransactionAcquisitionMetrics,
	observeTransactionAcquisition,
	renderTransactionAcquisitionMetrics,
};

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

export type { DatabasePoolMetrics, DatabasePoolSnapshot, NamedDatabasePoolSnapshot };
export {
	DATABASE_POOL_ACQUISITION_BUCKETS_SECONDS,
	DATABASE_POOL_ACQUISITION_OUTCOMES,
	renderDatabasePoolMetrics,
};
