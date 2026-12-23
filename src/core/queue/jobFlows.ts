import type { ServiceToken } from '../contracts/token';
import { guardMigrationRollback } from '../database/migrations/rollbackGuard';
import type { Migration } from '../database/migrations/types';
import type { TransactionSession } from '../database/session';
import { type FlowPublisher, jobFlowScope } from '../events/outbox/sqlOutbox';
import type { DurableListener } from '../events/outbox/types';
import { currentTenant } from '../tenant/tenantContext';

import type { Job } from './job';
import { runJobHandler } from './jobMiddleware';
import { snapshotQueuePayload } from './queuePayload';

const listener = 'strata.flow.run';

const eventName = 'strata.flow.ready';

const scope = 'tenant_id IS NOT DISTINCT FROM $2::bigint';

const maxSteps = 128;

export function createJobFlowMigration(name: string): Migration {
	return {
		name,
		async up(db) {
			await db.unsafe(`CREATE TABLE strata_job_flow (
				id uuid PRIMARY KEY, tenant_id bigint, kind text NOT NULL CHECK(kind IN ('chain','batch')),
				label varchar(128), unique_key varchar(256), plan text,
				total integer NOT NULL CHECK(total BETWEEN 1 AND 128), done integer[] NOT NULL DEFAULT '{}',
				cancelled boolean NOT NULL DEFAULT false, finished_at timestamptz,
				CHECK ((finished_at IS NULL) = (plan IS NOT NULL)))`);
			await db.unsafe(`CREATE UNIQUE INDEX strata_job_flow_unique ON strata_job_flow(tenant_id,unique_key)
				NULLS NOT DISTINCT WHERE unique_key IS NOT NULL`);
			await db.unsafe('ALTER TABLE strata_job_flow ENABLE ROW LEVEL SECURITY');
			await db.unsafe('ALTER TABLE strata_job_flow FORCE ROW LEVEL SECURITY');
			await db.unsafe(`CREATE POLICY strata_job_flow_scope ON strata_job_flow USING
				(tenant_id IS NOT DISTINCT FROM NULLIF(current_setting('app.tenant_id',true),'')::bigint)`);
		},
		async down(db, context) {
			await guardMigrationRollback(context, {
				async hasHistory() {
					const [row] = await db.unsafe<{ active: boolean }>(
						"SELECT row_security_active('strata_job_flow') OR EXISTS (SELECT 1 FROM strata_job_flow WHERE finished_at IS NULL) AS active",
					);

					return row?.active !== false;
				},
				message: 'Cannot drop job flows while outstanding work remains.',
			});
			await db.unsafe('DROP TABLE strata_job_flow');
		},
	};
}

type JobClass<P extends object = object> = (new () => Job<P>) & { readonly jobName: string };

type Kind = 'batch' | 'chain';

interface Options {
	name?: string;
	unique?: string;
}

export interface JobFlowStep {
	readonly name: string;
	readonly payload: object;
}

export interface JobFlowProgress {
	id: string;
	kind: Kind;
	name: string | null;
	total: number;
	completed: number;
	failed: number;
	cancelled: boolean;
	finished: boolean;
}

function checkText(value: string, max: number) {
	if (
		typeof value !== 'string' ||
		!value.trim() ||
		value.includes('\0') ||
		!value.isWellFormed() ||
		value.length > max
	) {
		throw new TypeError('Invalid job flow name or unique key.');
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Transactional, at-least-once workflows backed by the application's existing outbox. */
export class JobFlows {
	private declaration?: DurableListener;
	private readonly jobs = new Map<string, JobClass>();
	private readonly steps = new WeakSet<JobFlowStep>();
	constructor(
		private readonly resolve: () => FlowPublisher,
		classes: readonly JobClass[],
	) {
		for (const job of classes) {
			checkText(job.jobName, 128);

			if (this.jobs.has(job.jobName)) {
				throw new Error('Duplicate flow job.');
			}

			this.jobs.set(job.jobName, job);
		}
	}

	/** Share one declaration across independent application and outbox worker boots. */
	static define(token: ServiceToken<FlowPublisher>, classes: readonly JobClass[]) {
		const jobs = Object.freeze([...classes]);

		const owned = new WeakMap<FlowPublisher, JobFlows>();

		function using(publisher: FlowPublisher): JobFlows {
			const cached = owned.get(publisher);

			if (cached) {
				return cached;
			}

			const flows = new JobFlows(() => publisher, jobs);

			flows.declaration = delivery;
			owned.set(publisher, flows);

			return flows;
		}

		const delivery = Object.freeze<DurableListener>({
			name: listener,
			event: eventName,
			handle(event, context, execution) {
				return using(context.services.resolve(token)).listener.handle(event, context, execution);
			},
		});

		return Object.freeze({ listener: delivery, using });
	}

	step<P extends object>(job: JobClass<P>, payload: NoInfer<P>): JobFlowStep {
		if (this.jobs.get(job.jobName) !== job) {
			throw new Error('Unregistered flow job.');
		}

		const step = Object.freeze({ name: job.jobName, payload: snapshotQueuePayload(payload) });

		this.steps.add(step);

		return step;
	}

	chain(tx: TransactionSession, steps: readonly JobFlowStep[], options?: Options) {
		return this.dispatch(tx, 'chain', steps, options);
	}

	batch(tx: TransactionSession, steps: readonly JobFlowStep[], options?: Options) {
		return this.dispatch(tx, 'batch', steps, options);
	}

	unique<P extends object>(
		tx: TransactionSession,
		key: string,
		job: JobClass<P>,
		payload: NoInfer<P>,
	) {
		return this.chain(tx, [this.step(job, payload)], { unique: key });
	}

	private async dispatch(
		tx: TransactionSession,
		kind: Kind,
		steps: readonly JobFlowStep[],
		{ name, unique }: Options = {},
	): Promise<string | null> {
		const outbox = this.resolve();

		const tenantId = jobFlowScope(outbox, tx, this.declaration ?? this.listener);

		if (steps.length < 1 || steps.length > maxSteps) {
			throw new Error('Supply 1 to 128 jobs.');
		}

		if (name !== undefined) {
			checkText(name, 128);
		}

		if (unique !== undefined) {
			checkText(unique, 256);
		}

		const accepted = Array.from(steps);

		if (accepted.length !== steps.length || accepted.some((step) => !this.steps.has(step))) {
			throw new Error('Unregistered flow job.');
		}

		const plan = JSON.stringify(accepted);

		if (Buffer.byteLength(plan) > 262144) {
			throw new RangeError('Job flow plan exceeds 256 KiB.');
		}

		const id = crypto.randomUUID();

		const total = accepted.length;

		return tx.transaction(async (selected) => {
			const rows = await selected.execute({
				text: `INSERT INTO strata_job_flow(id,tenant_id,kind,label,unique_key,plan,total)
					VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id`,
				params: [id, tenantId, kind, name ?? null, unique ?? null, plan, total],
			});

			if (!rows.length) {
				return null;
			}

			const count = kind === 'chain' ? 1 : total;

			for (let index = 0; index < count; index++) {
				await outbox.publish(selected, eventName, {}, { id: `flow.${id}.${index}`, tenantId });
			}

			return id;
		});
	}

	async status(tx: TransactionSession, id: string): Promise<JobFlowProgress | null> {
		const [row] = await tx.execute<JobFlowProgress>({
			text: `SELECT id,kind,label AS name,total,cardinality(done) AS completed,cancelled,
				finished_at IS NOT NULL AS finished,
				(SELECT count(*)::int FROM generate_series(0,total-1) i JOIN strata_outbox_delivery d
					ON d.event_id='flow.'||f.id::text||'.'||i::text
					WHERE d.listener_name=$3 AND d.status='failed') AS failed
				FROM strata_job_flow f WHERE id=$1 AND ${scope}`,
			params: [id, jobFlowScope(this.resolve(), tx, this.declaration ?? this.listener), listener],
		});

		return row ?? null;
	}

	async cancel(tx: TransactionSession, id: string): Promise<boolean> {
		const rows = await tx.execute({
			text: `UPDATE strata_job_flow SET finished_at=now(), cancelled=true, plan=NULL, unique_key=NULL
				WHERE id=$1 AND ${scope} AND finished_at IS NULL RETURNING id`,
			params: [id, jobFlowScope(this.resolve(), tx, this.declaration ?? this.listener)],
		});

		return rows.length === 1;
	}

	readonly listener: DurableListener = Object.freeze<DurableListener>({
		name: listener,
		event: eventName,
		handle: async (event, context, execution) => {
			const match = /^flow\.([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.(0|[1-9]\d{0,2})$/.exec(
				event.id,
			);

			if (!match?.[1] || event.version !== 1) {
				throw new Error('Invalid flow delivery.');
			}

			const id = match[1];

			const index = Number(match[2]);

			const outbox = this.resolve();

			const tenant = currentTenant() ?? undefined;

			await context.database.transaction(async (tx) => {
				const tenantId = jobFlowScope(outbox, tx, this.declaration ?? this.listener);

				if (event.tenantId !== tenantId || (tenant?.id ?? null) !== tenantId) {
					throw new Error('Flow tenant mismatch.');
				}

				// Duplicate reservations serialize per position. Distinct batch jobs can run concurrently.
				await tx.execute({
					text: 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
					params: [event.id],
				});
				const [row] = await tx.execute<{
					kind: Kind;
					total: number;
					plan: string;
					completed: number;
				}>({
					text: `SELECT kind,total,plan,cardinality(done) AS completed FROM strata_job_flow
						WHERE id=$1 AND ${scope} AND finished_at IS NULL AND NOT ($3=ANY(done))`,
					params: [id, tenantId, index],
				});

				if (!row) {
					return;
				}

				const plan: unknown = JSON.parse(row.plan);

				const step: unknown = Array.isArray(plan) ? plan[index] : undefined;

				const Job =
					isRecord(step) && typeof step.name === 'string' ? this.jobs.get(step.name) : undefined;

				if (
					!Job ||
					!isRecord(step) ||
					!isRecord(step.payload) ||
					(row.kind === 'chain' && row.completed !== index)
				) {
					throw new Error('Unavailable or out-of-order flow step.');
				}

				const job = new Job();

				if (job.tenantScope === 'database' && !tenant) {
					throw new Error('Tenant job requires a tenant flow.');
				}

				context.signal.throwIfAborted();
				const payload = snapshotQueuePayload(step.payload);

				await runJobHandler(
					job,
					payload,
					{
						jobId: event.id,
						services: context.services,
						signal: context.signal,
						tenant,
						actor: execution?.actor,
						flow: { id, index, transaction: tx },
						tenantDatabase: job.tenantScope === 'database' ? tx : undefined,
						withTenantDatabase:
							tenant && !job.tenantScope ? (work) => tx.transaction(work) : undefined,
					},
					(scope) => job.handle(payload, scope, execution),
				);
				context.signal.throwIfAborted();
				const updated = await tx.execute({
					text: `UPDATE strata_job_flow SET done=array_append(done,$3),
						finished_at=CASE WHEN cardinality(done)+1=total THEN now() END,
						unique_key=CASE WHEN cardinality(done)+1<total THEN unique_key END,
						plan=CASE WHEN cardinality(done)+1<total THEN plan END
						WHERE id=$1 AND ${scope} AND finished_at IS NULL AND NOT ($3=ANY(done)) RETURNING id`,
					params: [id, tenantId, index],
				});

				if (!updated.length) {
					throw new Error('Flow cancelled during execution.');
				}

				if (row.kind === 'chain' && index + 1 < row.total) {
					await outbox.publish(tx, eventName, {}, { id: `flow.${id}.${index + 1}`, tenantId });
				}
			});
		},
	});
}
