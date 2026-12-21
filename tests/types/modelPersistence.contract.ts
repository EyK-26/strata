/** Positive installed model and table contracts. These functions are compiled without executing writes. */
import type { AfterCommitModelContext as RootAfterCommitContext } from '@getstrata/core';
import type { ExecutionContext } from '@getstrata/core/contracts/application';
import type { ExecutionPersistence } from '@getstrata/core/contracts/persistence';
import type {
	AfterCommitModelContext,
	AfterCommitModelListener,
} from '@getstrata/core/database/definitions';
import { defineModel, field, type ModelAttributes } from '@getstrata/core/database/model';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';

export class Lead extends defineModel({
	table: 'leads',
	fields: { id: field.string(), email: field.string(), attempts: field.number() },
}) {
	emailDomain() {
		return this.get('email').split('@').at(-1);
	}
}

class ChildLead extends Lead {}

export class Stock extends defineModel({
	table: 'stock',
	primaryKey: 'sku',
	fields: { sku: field.string(), quantity: field.number() },
}) {}

export type LeadRecord = ModelAttributes<Lead>;

export const leads = defineTable<LeadRecord, 'id'>({
	name: 'leads',
	primaryKey: 'id',
	columns: ['id', 'email', 'attempts'],
});

export const stock = defineTable<ModelAttributes<Stock>, 'sku'>({
	name: 'stock',
	primaryKey: 'sku',
	columns: ['sku', 'quantity'],
});

export async function persistenceContracts(database: DatabaseSession) {
	const inferred = database.table(leads);

	const explicit = database.table<LeadRecord, 'id'>(leads);

	for (const query of [inferred, explicit]) {
		const result: LeadRecord | null = await query.upsert(
			{ id: 'fixture', email: 'fixture@example.test', attempts: 0 },
			['email'],
			['email'],
		);

		const found: LeadRecord | null = await query.findById('fixture');

		void [result, found];
	}

	const table = database.table(stock);

	const key: 'sku' = table.getTable().primaryKey;

	const result: ModelAttributes<Stock> | null = await table.upsert(
		{ sku: 'fixture', quantity: 0 },
		['sku'],
		['quantity'],
	);

	const derived: ChildLead = await database.model(ChildLead).findOrFail('fixture');

	const domain: string | undefined = derived.emailDomain();

	const model: Stock | null = await Stock.find('fixture');

	void [key, result, domain, model];
}

/** This copied installed contract verifies root and definitions context exports. */
export function afterCommitContextContract(context: AfterCommitModelContext) {
	const root: RootAfterCommitContext = context;

	const definitions: AfterCommitModelContext = root;

	const persistence: ExecutionPersistence = definitions;

	const execution: ExecutionContext = context.execution;

	const databaseOnly: (
		row: Readonly<LeadRecord>,
		context: Readonly<{ database: DatabaseSession }>,
	) => void = () => {};

	const listener: AfterCommitModelListener<LeadRecord> = databaseOnly;

	const contextual: AfterCommitModelListener<LeadRecord> = async (_row, supplied) => {
		const snapshot: ExecutionContext = supplied.execution;

		if (typeof snapshot.tenant?.id === 'number') {
			await supplied.policy.run(
				supplied.database,
				{ kind: 'tenant', tenantId: snapshot.tenant.id },
				async (selected) => {
					await selected.execute({ text: 'SELECT 1', params: [] });
				},
			);
		}
	};

	// @ts-expect-error Publication context root is readonly.
	context.database = persistence.database;
	// @ts-expect-error Publication policy is readonly.
	context.policy = persistence.policy;
	// @ts-expect-error Publishing execution cannot be replaced.
	context.execution = execution;
	// @ts-expect-error Execution identity is immutable.
	context.execution.executionId = 'replacement';

	if (context.execution.tenant) {
		// @ts-expect-error Established tenant snapshot is immutable.
		context.execution.tenant.id = 2;
	}

	// @ts-expect-error Execution principal is immutable.
	context.execution.actor = { kind: 'system', policy: 'replacement' };

	if (context.execution.actor?.kind === 'principal') {
		// @ts-expect-error Principals retain readonly claims.
		context.execution.actor.claims.id = 2;
	}

	// @ts-expect-error Publication database remains a root facade, not a transaction.
	context.database.requestRollback();
	// @ts-expect-error Existing execution ownership is not exposed to application listeners.
	context.ownership;
	void listener;
	void contextual;
}
