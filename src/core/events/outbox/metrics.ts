import {
	createSampleCollector,
	type SampleCollector,
	type SampleOptions,
} from '../../metrics/sampleCollector';

export type OutboxMetricState =
	| 'pending_due'
	| 'pending_waiting'
	| 'processing_active'
	| 'processing_expired'
	| 'processing_unleased'
	| 'failed';

interface OutboxMetricsSnapshot {
	readonly states: readonly {
		readonly state: OutboxMetricState;
		readonly count: number;
		readonly capped: boolean;
		readonly actionableLatenessSeconds: number | null;
	}[];
}

const specifications = [
	{ state: 'pending_due', status: 'pending', column: 'available_at', predicate: '<=', age: true },
	{
		state: 'pending_waiting',
		status: 'pending',
		column: 'available_at',
		predicate: '>',
		age: false,
	},
	{
		state: 'processing_active',
		status: 'processing',
		column: 'lease_until',
		predicate: '>',
		age: false,
	},
	{
		state: 'processing_expired',
		status: 'processing',
		column: 'lease_until',
		predicate: '<=',
		age: true,
	},
	{
		state: 'processing_unleased',
		status: 'processing',
		column: 'lease_until',
		predicate: 'IS NULL',
		age: false,
	},
	{ state: 'failed', status: 'failed', column: 'available_at', predicate: '', age: false },
] as const;

// Existing status/time indexes support each capped range. Completed history is never counted.
const snapshotQuery = `WITH snapshot_clock AS MATERIALIZED (
  SELECT CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT) AS now_ms
), ${specifications
	.map(
		(spec, index) => `sample_${index} AS (
  SELECT ${spec.column} AS timestamp_ms FROM strata_outbox_delivery
  WHERE status = '${spec.status}'${spec.predicate ? ` AND ${spec.column} ${spec.predicate}${spec.predicate === 'IS NULL' ? '' : ' (SELECT now_ms FROM snapshot_clock)'}` : ''}
  ORDER BY ${spec.column}, event_id, listener_name LIMIT $1
)`,
	)
	.join(',\n')}
${specifications
	.map(
		(spec, index) => `SELECT '${spec.state}' AS state, COUNT(*)::integer AS count,
  ${spec.age ? `COALESCE(GREATEST(0, (SELECT now_ms FROM snapshot_clock) - MIN(timestamp_ms)), 0)::float8 / 1000` : 'NULL::float8'} AS lateness_seconds
  FROM sample_${index}`,
	)
	.join('\nUNION ALL\n')}`;

function createOutboxMetricsCollector(
	options: SampleOptions,
): SampleCollector<OutboxMetricsSnapshot> {
	return createSampleCollector('outbox', options, async (database, sampleLimit) => {
		const rows = await database.execute<{
			state: OutboxMetricState;
			count: number;
			lateness_seconds: number | null;
		}>({ text: snapshotQuery, params: [sampleLimit + 1] });

		return {
			states: rows.map(({ state, count, lateness_seconds }) => ({
				state,
				count: Math.min(count, sampleLimit),
				capped: count > sampleLimit,
				actionableLatenessSeconds: lateness_seconds,
			})),
		};
	});
}

function renderOutboxMetrics(snapshot: OutboxMetricsSnapshot): string {
	const lines = [
		'# HELP strata_outbox_collector_success Whether outbox collection succeeded.',
		'# TYPE strata_outbox_collector_success gauge',
		'strata_outbox_collector_success 1',
		'# HELP strata_outbox_deliveries_sample Bounded per-state delivery count; lower bound when capped.',
		'# TYPE strata_outbox_deliveries_sample gauge',
		'# HELP strata_outbox_sample_capped Whether the delivery sample is truncated.',
		'# TYPE strata_outbox_sample_capped gauge',
		'# HELP strata_outbox_actionable_lateness_seconds Oldest due-time or expired-lease lateness, not original event age.',
		'# TYPE strata_outbox_actionable_lateness_seconds gauge',
	];

	for (const { state, count, capped, actionableLatenessSeconds } of snapshot.states) {
		lines.push(
			`strata_outbox_deliveries_sample{state="${state}"} ${count}`,
			`strata_outbox_sample_capped{state="${state}"} ${Number(capped)}`,
		);

		if (actionableLatenessSeconds !== null) {
			lines.push(
				`strata_outbox_actionable_lateness_seconds{state="${state}"} ${actionableLatenessSeconds}`,
			);
		}
	}

	return `${lines.join('\n')}\n`;
}

export type { OutboxMetricsSnapshot };
// Internal SQL plan fixture; not re-exported by the public outbox entrypoint.
export { createOutboxMetricsCollector, renderOutboxMetrics, snapshotQuery };
