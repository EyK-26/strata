/**
 * The tables of the integrations `defineApplication` can switch on. A migration file of the application
 * calls a factory: `bun strata install billing|webhooks` writes it.
 */
import type { Migration } from '#core/database/migrations/types';
import { Schema } from '#core/database/schema/index';
import { enableTenantRlsSql, type PostgresRuntimeGrants } from '#core/tenant/enableTenantRls';

export interface IntegrationMigrationOptions {
	/** The application uses `tenancy: 'rls'`: workspace columns and forced row-level security. */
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
	const tenantColumn = rls
		? '\n    tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,'
		: '';

	const owner = rls
		? 'tenant_id INTEGER NOT NULL UNIQUE REFERENCES tenant(id) ON DELETE CASCADE,\n    UNIQUE (stripe_customer_id, tenant_id)'
		: 'user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE';

	// Under RLS the key carries the workspace, so a subscription cannot name another's customer.
	const customer = rls ? 'stripe_customer_id, tenant_id' : 'stripe_customer_id';

	const up = [
		`CREATE TABLE stripe_customer (
    stripe_customer_id TEXT PRIMARY KEY CHECK (stripe_customer_id ~ '^cus_[A-Za-z0-9]+$'),
    ${owner}
  )`,
		`CREATE TABLE subscription (
    id SERIAL PRIMARY KEY,${tenantColumn}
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
    id TEXT PRIMARY KEY,${tenantColumn}
    stripe_customer_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (${customer}) REFERENCES stripe_customer (${customer}) ON UPDATE CASCADE ON DELETE CASCADE
  )`,
		`CREATE INDEX stripe_webhook_event_customer_lookup ON stripe_webhook_event (stripe_customer_id)`,
	];

	if (rls) {
		up.push(
			enableTenantRlsSql('stripe_customer'),
			// The webhook finds the one customer it names before it has a workspace.
			'CREATE POLICY stripe_customer_lookup ON stripe_customer FOR SELECT USING (stripe_customer_id = app_bypass_identifier())',
			enableTenantRlsSql('subscription'),
			enableTenantRlsSql('stripe_webhook_event'),
		);
	}

	return {
		name,
		async up(db) {
			for (const statement of up) {
				await db.unsafe(statement);
			}
		},
		async down(db, context) {
			await Schema.run(db, (schema) => {
				schema.dropIfEmpty('stripe_webhook_event', context);
				schema.dropIfEmpty('subscription', context);
				schema.dropIfEmpty('stripe_customer', context);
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
				schema.create('webhooks', (table) => {
					table.id();

					if (rls) {
						table.foreignId('tenant_id', 'integer').constrained('tenant');
						table.unique(['tenant_id', 'id']);
					}

					table.text('url');
					table.text('events');
					table.text('secret').nullable();
					table.timestamp('created_at').defaultRaw('NOW()');
					table.partialIndex(
						rls ? ['tenant_id', 'events', 'id'] : ['events', 'id'],
						'secret IS NOT NULL',
					);
				});
				schema.create('webhook_deliveries', (table) => {
					table.bigId();

					if (rls) {
						table.integer('tenant_id');
					}

					const webhook = table.foreignId('webhook_id', 'integer');

					if (rls) {
						webhook.constrainedToTenant('webhooks');
					} else {
						webhook.constrained('webhooks');
					}

					table.string('delivery_id', 64);
					table.string('event', 128);
					table.text('payload');
					table.integer('response_status').nullable();
					table.string('outcome', 32);
					table.timestamp('attempted_at').defaultRaw('NOW()');
					table.check(
						"outcome IN ('delivered', 'removed', 'http_error', 'transport_error', 'secret_unavailable')",
					);
					table.index(rls ? ['tenant_id', 'webhook_id', 'id'] : ['webhook_id', 'id']);
					table.partialIndex(
						rls ? ['tenant_id', 'webhook_id', 'delivery_id'] : ['webhook_id', 'delivery_id'],
						"outcome IN ('delivered', 'removed')",
					);
				});

				if (rls) {
					schema.enableTenantRls('webhooks');
					schema.enableTenantRls('webhook_deliveries');
				}
			});
		},
		async down(db, context) {
			await Schema.run(db, (schema) => {
				schema.dropIfEmpty('webhook_deliveries', context);
				schema.dropIfEmpty('webhooks', context);
			});
		},
	};
}
