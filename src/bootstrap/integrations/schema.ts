/**
 * The tables of the integrations `defineApplication` can switch on. A migration file of the application
 * calls a factory: `bun strata install billing|webhooks` writes it.
 */
import type { Migration } from '#core/database/migrations/types';
import { Schema } from '#core/database/schema/schema';
import {
	enableWorkspaceRlsSql,
	type PostgresRuntimeGrants,
} from '#core/workspace/enableWorkspaceRls';

interface IntegrationMigrationOptions {
	/** The application has workspaces: workspace columns and forced row-level security. */
	readonly rls?: boolean;
}

/** Runtime-role privileges of these tables under RLS, applied while the integration is on. */
export const BILLING_RUNTIME_GRANTS: PostgresRuntimeGrants = Object.freeze({
	// A link is written once: only the operations login moves it.
	stripe_customer: { privileges: ['SELECT', 'INSERT'], forced: true },
	// Stripe event ids are globally unique, with a forced workspace write policy.
	stripe_webhook_event: { privileges: ['INSERT'], forced: true },
	subscription: { privileges: ['SELECT', 'INSERT', 'UPDATE'], forced: true },
});

export const WEBHOOK_RUNTIME_GRANTS: PostgresRuntimeGrants = Object.freeze({
	webhook_deliveries: { privileges: ['SELECT', 'INSERT'], forced: true },
	webhooks: { privileges: ['SELECT', 'INSERT', 'UPDATE'], forced: true },
});

/** A deleted owner takes its link and its subscriptions with it. */
export function createBillingSchemaMigration(
	name: string,
	{ rls = false }: IntegrationMigrationOptions = {},
): Migration {
	const workspaceColumn = rls
		? '\n    workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,'
		: '';

	const owner = rls
		? 'workspace_id INTEGER NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,\n    UNIQUE (stripe_customer_id, workspace_id)'
		: 'user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE';

	// Under RLS the key carries the workspace, so a subscription cannot name another's customer.
	const customer = rls ? 'stripe_customer_id, workspace_id' : 'stripe_customer_id';

	const up = [
		`CREATE TABLE stripe_customer (
    stripe_customer_id TEXT PRIMARY KEY CHECK (stripe_customer_id ~ '^cus_[A-Za-z0-9]+$'),
    ${owner}
  )`,
		`CREATE TABLE subscription (
    id SERIAL PRIMARY KEY,${workspaceColumn}
    stripe_customer_id TEXT NOT NULL,
    stripe_subscription_id TEXT UNIQUE NOT NULL,
    stripe_price_ids JSONB NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    stripe_event_time TIMESTAMPTZ NOT NULL,
    current_period_end TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (${customer}) REFERENCES stripe_customer (${customer}) ON UPDATE CASCADE ON DELETE CASCADE
  )`,
		`CREATE INDEX subscription_customer_lookup ON subscription (stripe_customer_id)`,
		`CREATE TABLE stripe_webhook_event (
    id TEXT PRIMARY KEY,${workspaceColumn}
    stripe_customer_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (${customer}) REFERENCES stripe_customer (${customer}) ON UPDATE CASCADE ON DELETE CASCADE
  )`,
		`CREATE INDEX stripe_webhook_event_customer_lookup ON stripe_webhook_event (stripe_customer_id)`,
	];

	if (rls) {
		up.push(
			enableWorkspaceRlsSql('stripe_customer'),
			// The webhook finds the one customer it names before it has a workspace.
			'CREATE POLICY stripe_customer_lookup ON stripe_customer FOR SELECT USING (stripe_customer_id = app_account_identifier())',
			enableWorkspaceRlsSql('subscription'),
			enableWorkspaceRlsSql('stripe_webhook_event'),
		);
	}

	return {
		name,
		async up(db) {
			for (const statement of up) {
				await db.unsafe(statement);
			}
		},
		async down(db) {
			await Schema.run(db, (schema) => {
				schema.dropIfEmpty('stripe_webhook_event');
				schema.dropIfEmpty('subscription');
				schema.dropIfEmpty('stripe_customer');
			});
		},
	};
}

export function createWebhooksSchemaMigration(
	name: string,
	{ rls = false }: IntegrationMigrationOptions = {},
): Migration {
	return {
		name,
		async up(db) {
			await Schema.run(db, (schema) => {
				const create = rls ? 'createWorkspaceTable' : 'create';

				schema[create]('webhooks', (table) => {
					table.id();
					table.text('url');
					table.text('events');
					table.text('secret').nullable();
					table.timestamp('created_at').defaultRaw('NOW()');
					table.partialIndex(
						rls ? ['workspace_id', 'events', 'id'] : ['events', 'id'],
						'secret IS NOT NULL',
					);
				});
				schema[create]('webhook_deliveries', (table) => {
					table.bigId();

					const webhook = table.foreignId('webhook_id');

					if (rls) {
						webhook.constrainedToWorkspace('webhooks').cascadeOnDelete();
					} else {
						webhook.constrained('webhooks').cascadeOnDelete();
					}

					table.string('delivery_id', 64);
					table.string('event', 128);
					table.integer('response_status').nullable();
					table.string('outcome', 32);
					table.timestamp('attempted_at').defaultRaw('NOW()');
					table.check(
						"outcome IN ('delivered', 'removed', 'http_error', 'transport_error', 'secret_unavailable')",
					);
					table.index(rls ? ['workspace_id', 'webhook_id', 'id'] : ['webhook_id', 'id']);
					table.partialIndex(
						rls ? ['workspace_id', 'webhook_id', 'delivery_id'] : ['webhook_id', 'delivery_id'],
						"outcome IN ('delivered', 'removed')",
					);
				});
			});
		},
		async down(db) {
			await Schema.run(db, (schema) => {
				schema.dropIfEmpty('webhook_deliveries');
				schema.dropIfEmpty('webhooks');
			});
		},
	};
}
