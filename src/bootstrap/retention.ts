/** What an application deletes by itself, and the one way it deletes it. */

import { defineEnvSchema, resolveEnv } from '#core/config/envSchema';
import type { ExecutionEnvelope } from '#core/contracts/application';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import { DATABASE_NOW } from '#core/events/outbox/support';

const BATCH_SIZE = 1_000;

/** A week at least: Stripe repeats an event for some days. */
const retentionEnvSchema = defineEnvSchema({
	RETENTION_DAYS: { integer: true, minimum: 7, maximum: 36_500, default: '90' },
});

/** The rows of one table that may go. `where` and `order` call the table `expired`. */
interface PruneRule {
	readonly table: string;
	readonly where: string;
	readonly order: string;
	readonly params: readonly unknown[];
}

interface PrunedRows {
	readonly table: string;
	readonly count: number;
}

const expiredCredentials = (table: string): PruneRule => ({
	table,
	where: 'expired.expires_at < NOW()',
	order: 'expired.expires_at, expired.id',
	params: [],
});

const olderThan = (table: string, column: string, days: number): PruneRule => ({
	table,
	where: `expired.${column} < NOW() - make_interval(days => $1::integer)`,
	order: 'expired.id',
	params: [days],
});

/** Events whose deliveries all completed. One with an unfinished or failed delivery stays. */
function completedEvents(days: number): PruneRule {
	// A sub-select is evaluated once, so the index on `created_at` bounds the scan.
	const cutoff = `(SELECT ${DATABASE_NOW} - $1::bigint * 86400000)`;

	return {
		table: 'strata_outbox_event',
		where: `expired.created_at < ${cutoff} AND EXISTS (
	SELECT 1 FROM strata_outbox_delivery AS delivery WHERE delivery.event_id = expired.id
) AND NOT EXISTS (
	SELECT 1 FROM strata_outbox_delivery AS delivery WHERE delivery.event_id = expired.id
		AND (delivery.status <> 'completed' OR delivery.completed_at IS NULL
			OR delivery.completed_at >= ${cutoff})
)`,
		order: 'expired.created_at, expired.id',
		params: [days],
	};
}

interface PruningSelection {
	readonly accounts: boolean;
	readonly billing: boolean;
	readonly webhooks: boolean;
}

/** Everything an application prunes: expired credentials, and records past `RETENTION_DAYS`. */
function pruningRules(
	{ accounts, billing, webhooks }: PruningSelection,
	environment: Readonly<Record<string, string | undefined>>,
): { readonly credentials: readonly PruneRule[]; readonly records: readonly PruneRule[] } {
	const days = resolveEnv(retentionEnvSchema, environment).RETENTION_DAYS;

	return {
		credentials: accounts
			? ['auth_one_time_tokens', 'sessions', 'api_tokens', 'auth_passkey_challenges'].map(
					expiredCredentials,
				)
			: [],
		records: [
			completedEvents(days),
			olderThan('failed_job', 'failed_at', days),
			...(billing ? [olderThan('stripe_webhook_event', 'processed_at', days)] : []),
			// One day longer than a failed job, so a delivery is still known while it can be retried.
			...(webhooks ? [olderThan('webhook_deliveries', 'attempted_at', days + 1)] : []),
		],
	};
}

interface TableRights {
	readonly table: string;
	readonly privileges: readonly ('SELECT' | 'INSERT' | 'UPDATE' | 'DELETE')[];
}

/**
 * What the schedule, durable events and pruning need of the login they run on, which is the
 * operations login in an application with workspaces. `strata doctor` asks for them.
 */
function maintenanceRights(rules: readonly PruneRule[]): readonly TableRights[] {
	const pruned = rules.map(({ table }) => table);

	return [
		{ table: 'scheduled_run', privileges: ['SELECT', 'INSERT', 'UPDATE'] },
		{ table: 'strata_outbox_delivery', privileges: ['SELECT', 'UPDATE'] },
		...pruned.map((table) => ({ table, privileges: ['SELECT', 'UPDATE', 'DELETE'] as const })),
	];
}

interface PruneRun {
	readonly invoke: PersistenceInvocation;
	readonly envelope: ExecutionEnvelope;
	/** Called before each batch; throws to stop the run. */
	readonly check?: () => Promise<void>;
}

/**
 * Deletes in batches, each in its own transaction, until one is not full. A failure or a stop
 * keeps what the earlier batches deleted, and the error says how much that was.
 */
async function pruneRows(
	rules: readonly PruneRule[],
	{ invoke, envelope, check }: PruneRun,
): Promise<readonly PrunedRows[]> {
	const pruned: { table: string; count: number }[] = [];

	try {
		for (const { table, where, order, params } of rules) {
			const text = `WITH chosen AS (
	SELECT expired.id FROM ${table} AS expired WHERE ${where}
	ORDER BY ${order} LIMIT ${BATCH_SIZE} FOR UPDATE SKIP LOCKED
)
DELETE FROM ${table} AS target USING chosen WHERE target.id = chosen.id RETURNING target.id`;

			const total = { table, count: 0 };

			pruned.push(total);

			let removed: number;

			do {
				await check?.();
				removed = await invoke(envelope, ({ database }) =>
					database.transaction(async (selected) => {
						const rows = await selected.execute({ text, params: [...params] });

						envelope.signal?.throwIfAborted();

						return rows.length;
					}),
				);
				total.count += removed;
			} while (removed === BATCH_SIZE);
		}
	} catch (error) {
		const deleted = pruned
			.filter(({ count }) => count > 0)
			.map(({ table, count }) => `${count} from ${table}`);

		if (deleted.length === 0) {
			throw error;
		}

		throw new Error(
			`Pruning stopped at ${pruned.at(-1)?.table}. Already deleted: ${deleted.join(', ')}.`,
			{ cause: error },
		);
	}

	return pruned;
}

export type { PrunedRows, PruneRule, PruneRun, PruningSelection, TableRights };
export { maintenanceRights, pruneRows, pruningRules, retentionEnvSchema };
