import type { ExecutionContext } from '#core/contracts/application';
import type { ExecutionPersistence } from '#core/contracts/persistence';
/** Positive model and table contracts. These functions are compiled without executing writes. */
import type { AfterCommitModelContext, AfterCommitModelListener } from '#core/database/definitions';
import { defineModel, field } from '#core/database/modelAuthoring';
import type { ModelAttributes } from '#core/database/modelQuery';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';

class Lead extends defineModel({
	table: 'leads',
	fields: { id: field.string(), email: field.string(), attempts: field.number() },
}) {
	emailDomain() {
		return this.get('email').split('@').at(-1);
	}
}

class ChildLead extends Lead {}

class Stock extends defineModel({
	table: 'stock',
	primaryKey: 'sku',
	fields: { sku: field.string(), quantity: field.number() },
}) {}

type LeadRecord = ModelAttributes<Lead>;

const leads = defineTable<LeadRecord, 'id'>({
	name: 'leads',
	primaryKey: 'id',
	columns: ['id', 'email', 'attempts'],
});

const stock = defineTable<ModelAttributes<Stock>, 'sku'>({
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

	const result: ModelAttributes<Stock> | null = await table.upsert(
		{ sku: 'fixture', quantity: 0 },
		['sku'],
		['quantity'],
	);

	const derived: ChildLead = await database.model(ChildLead).findOrFail('fixture');

	const domain: string | undefined = derived.emailDomain();

	const model: Stock | null = await Stock.find('fixture');

	void [result, domain, model];
}

/** What an after-commit listener gets is readonly and leaves ownership with the framework. */
export function afterCommitContextContract(context: AfterCommitModelContext) {
	const persistence: ExecutionPersistence = context;

	const execution: ExecutionContext = context.execution;

	const databaseOnly: (
		row: Readonly<LeadRecord>,
		context: Readonly<{ database: DatabaseSession }>,
	) => void = () => {};

	const listener: AfterCommitModelListener<LeadRecord> = databaseOnly;

	const contextual: AfterCommitModelListener<LeadRecord> = async (_row, supplied) => {
		const snapshot: ExecutionContext = supplied.execution;

		if (typeof snapshot.workspace?.id === 'number') {
			await supplied.policy.run(
				supplied.database,
				{ kind: 'workspace', workspaceId: snapshot.workspace.id },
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

	if (context.execution.workspace) {
		// @ts-expect-error Established workspace snapshot is immutable.
		context.execution.workspace.id = 2;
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
