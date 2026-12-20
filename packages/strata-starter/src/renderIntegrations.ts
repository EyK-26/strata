import { enableTenantRlsSql } from '../../../src/core/tenant/enableTenantRls.ts';
import { tenantIsolationPolicy } from '../../../src/core/tenant/tenantRlsPolicy.ts';

import { ControllerActions, renderAction, type RenderedHttpFeature } from './controllerActions.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';
import { SQL_COLUMNS } from './renderMigrations.ts';

function billingMigrationName(plan: StarterFeaturePlan): string | null {
	if (!plan.layers.extras.billing) {
		return null;
	}

	return plan.layers.extras.webhooks ? '0003_billing_schema' : '0002_billing_schema';
}

function renderBillingMigration(plan: StarterFeaturePlan): string | null {
	const name = billingMigrationName(plan);

	if (!name) {
		return null;
	}

	const d = SQL_COLUMNS;

	const tenant = plan.decisions.rls;

	const tenantColumn = tenant ? '\n    tenant_id INTEGER NOT NULL REFERENCES tenant(id),' : '';

	const up = [
		`CREATE TABLE subscription (
    id ${d.id},${tenantColumn}
    stripe_subscription_id ${d.keyText} UNIQUE NOT NULL,
    plan ${d.defaultText} NOT NULL DEFAULT 'free',
    status ${d.defaultText} NOT NULL,
    stripe_event_time TIMESTAMPTZ NOT NULL,
    current_period_end ${d.timestampNull},
    created_at ${d.timestamp},
    updated_at ${d.timestamp}
  )`,
		`CREATE TABLE stripe_webhook_event (
    id ${d.keyText} PRIMARY KEY,${tenantColumn}
    event_type ${d.keyText} NOT NULL,
    processed_at ${d.timestamp}
  )`,
	];

	if (tenant) {
		up.push(
			'CREATE INDEX subscription_workspace_lookup ON subscription (tenant_id, stripe_event_time DESC, id DESC)',
			enableTenantRlsSql('subscription'),
			enableTenantRlsSql('stripe_webhook_event'),
			`CREATE TABLE stripe_customer_workspace (
    tenant_id INTEGER PRIMARY KEY REFERENCES tenant(id),
    stripe_customer_id TEXT NOT NULL UNIQUE CHECK (stripe_customer_id ~ '^cus_[A-Za-z0-9]+$')
  )`,
			tenantIsolationPolicy(
				'stripe_customer_workspace',
				'tenant_id = app_current_tenant_id() OR stripe_customer_id = app_bypass_identifier()',
			),
		);
	}

	return `import type { Migration } from "@getstrata/core/database/migrations/types";
import { Schema } from "@getstrata/core/database/schema";

const migration: Migration = {
  name: ${JSON.stringify(name)},
  async up(db) {
${up.map((sql) => `    await db.unsafe(${JSON.stringify(sql)});`).join('\n')}
  },
  async down(db, context) {
    await Schema.run(db, (schema) => {
      schema.dropIfEmpty("stripe_webhook_event", context);
      schema.dropIfEmpty("subscription", context);${tenant ? '\n      schema.dropIfEmpty("stripe_customer_workspace", context);' : ''}
    });
  },
};

export default migration;
`;
}

function renderApplyStripeWebhook(plan: StarterFeaturePlan): string {
	const tenant = plan.decisions.rls;

	return `import { BadRequestError } from "@getstrata/core/errors/http";
import type { BusinessRequestPorts } from "@getstrata/bootstrap/persistenceContracts";

interface StripeWebhookEvent {
  id: string;
  type: string;
  created: number;
  data: { object: Record<string, unknown> };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function readStripeEvent(body: string): StripeWebhookEvent {
  const value: unknown = parseBody(body);

  if (!record(value) || typeof value.id !== "string" || value.id.length > 255 || !/^evt_[A-Za-z0-9]+$/u.test(value.id) ||
    typeof value.type !== "string" || !value.type || value.type.length > 255 ||
    typeof value.created !== "number" || !Number.isSafeInteger(value.created) || value.created < 0 || value.created > 253402300799 ||
    !record(value.data) || !record(value.data.object)) {
    throw new BadRequestError("Invalid Stripe event.");
  }

  return { id: value.id, type: value.type, created: value.created, data: { object: value.data.object } };
}

function parseBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new BadRequestError("Invalid Stripe JSON.");
  }
}

export function readStripeSubscription(event: StripeWebhookEvent) {
  if (!["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"].includes(event.type)) {
    return null;
  }

  const { id, customer, status, current_period_end: periodEnd } = event.data.object;

  const statuses = ["incomplete", "incomplete_expired", "trialing", "active", "past_due", "canceled", "unpaid", "paused"];

  if (typeof id !== "string" || id.length > 255 || !/^sub_[A-Za-z0-9]+$/u.test(id) ||
    typeof customer !== "string" || customer.length > 255 || !/^cus_[A-Za-z0-9]+$/u.test(customer) ||
    typeof status !== "string" || !statuses.includes(status)) {
    throw new BadRequestError("Invalid Stripe subscription.");
  }

  return {
    id,
    customer,
    status: event.type === "customer.subscription.deleted" ? "canceled" : status,
    eventTime: new Date(event.created * 1000),
    periodEnd: typeof periodEnd === "number" && Number.isSafeInteger(periodEnd) && periodEnd >= 0 && periodEnd <= 253402300799
      ? new Date(periodEnd * 1000)
      : null,
  };
}

/** Runs in the selected workspace transaction. Map Stripe prices to your app's plans here. */
export async function applyStripeWebhook(event: StripeWebhookEvent, ports: BusinessRequestPorts): Promise<void> {
  const subscription = readStripeSubscription(event);

  if (!subscription) {
    return;
  }

  await ports.database.execute({
    text: \`INSERT INTO subscription (stripe_subscription_id, status, stripe_event_time, current_period_end${tenant ? ', tenant_id' : ''})
      VALUES ($1, $2, $3, $4${tenant ? ', $5' : ''}) ON CONFLICT (stripe_subscription_id) DO UPDATE
      SET status = EXCLUDED.status, stripe_event_time = EXCLUDED.stripe_event_time,
        current_period_end = EXCLUDED.current_period_end, updated_at = NOW()
      WHERE subscription.status <> 'canceled' AND (
        subscription.stripe_event_time < EXCLUDED.stripe_event_time OR
        (subscription.stripe_event_time = EXCLUDED.stripe_event_time AND EXCLUDED.status = 'canceled')
      )\`,
    params: [subscription.id, subscription.status, subscription.eventTime, subscription.periodEnd${tenant ? ', ports.established.tenant.id' : ''}],
  });
}
`;
}

function renderBillingParts(plan: StarterFeaturePlan, actions?: ControllerActions) {
	const tenant = plan.decisions.rls;

	const support = `import type { AppModule, ModuleRouteContext } from "@getstrata/bootstrap/contracts";
import type { VerifiedTenantResolver } from "@getstrata/bootstrap/persistenceContracts";
import { jsonResponse } from "@getstrata/core/http/response";
import { verifyStripeWebhookSignature } from "@getstrata/core/security/stripeWebhook";
import { applyStripeWebhook, readStripeEvent, readStripeSubscription } from "../../billing/applyStripeWebhook.ts";
import { APPLICATION_BILLING } from "@getstrata/bootstrap/application";

`;

	const verify = `async (request, ${tenant ? 'ports' : '_ports'}) => {
    if (!billingEnabled) {
      return new Response("Not found", { status: 404 });
    }

    if (!secret) {
      return jsonResponse({ error: "STRIPE_WEBHOOK_SECRET is not set." }, { status: 503 });
    }

    const body = await request.clone().text();

    verifyStripeWebhookSignature(body, request.headers.get("stripe-signature"), secret);
    const event = readStripeEvent(body);

    const subscription = readStripeSubscription(event);

    if (!subscription) {
      return jsonResponse({ received: true, ignored: true });
    }
${
	tenant
		? `
    const [workspace] = await ports.policy.run(
      ports.database,
      { kind: "identifier", identifier: subscription.customer },
      (database) => database.execute<{ tenant_id: number }>({
        text: "SELECT tenant_id FROM stripe_customer_workspace WHERE stripe_customer_id = $1",
        params: [subscription.customer],
      }),
    );

    return workspace?.tenant_id ?? jsonResponse({ error: "Stripe customer is not linked to a workspace." }, { status: 409 });
`
		: '\n    return 1;\n'
}  }`;

	const verifiedTenant = actions ? 'controller.verifyStripeTenant' : 'verifyStripeTenant';

	const routes = `${
		actions
			? `export function billingApiRoutes({ kernel, dependencies }: ModuleRouteContext): AppRouteDeclarations {
    const { enabled, stripeSecret } = dependencies.container.get(APPLICATION_BILLING);

    const controller = new BillingController(enabled, stripeSecret);`
			: `const billingModule: AppModule = {
  name: "billing",
  order: 40,
  routes({ kernel, dependencies }) {
    const { enabled: billingEnabled, stripeSecret: secret } = dependencies.container.get(APPLICATION_BILLING);
    const verifyStripeTenant: VerifiedTenantResolver = ${verify};`
	}

    return {
      "/billing/webhooks/stripe": {
        POST: kernel.route(${renderAction(
					actions,
					'stripeWebhook',
					`async (request, ports) => {
          const event = readStripeEvent(await request.text());

          const applied = await ports.database.transaction(async (database) => {
            const recorded = await database.execute<{ recorded: number }>({
              text: "INSERT INTO stripe_webhook_event (id, event_type${tenant ? ', tenant_id' : ''}) VALUES ($1, $2${tenant ? ', $3' : ''}) ON CONFLICT DO NOTHING RETURNING 1 AS recorded",
              params: [event.id, event.type${tenant ? ', ports.established.tenant.id' : ''}],
            });

            if (recorded.length === 0) {
              return false;
            }

            await applyStripeWebhook(event, { ...ports, database });

            return true;
          });

          return jsonResponse({ received: true, duplicate: !applied, id: event.id, type: event.type });
        }`,
				)}, { verifiedTenant: ${verifiedTenant}, csrf: "exempt", openApi: {
          summary: "Receive a Stripe billing event",
          parameters: [{ name: "Stripe-Signature", in: "header", required: true, schema: { type: "string" } }],
          requestBody: { required: true, content: { "application/json": {
            "x-strata-raw-body": true,
            schema: {
              type: "object", required: ["id", "type", "created", "data"], properties: {
                id: { type: "string", pattern: "^evt_[A-Za-z0-9]+$", maxLength: 255 },
                type: { type: "string", minLength: 1, maxLength: 255 },
                created: { type: "integer", minimum: 0, maximum: 253402300799 },
                data: { type: "object", properties: { object: { type: "object" } }, required: ["object"] },
              },
            },
          } } },
          responses: {
            200: { description: "Event accepted, ignored, or already processed", content: { "application/json": { schema: {
              type: "object", required: ["received"], properties: {
                received: { const: true }, ignored: { type: "boolean" }, duplicate: { type: "boolean" }, id: { type: "string" }, type: { type: "string" },
              },
            } } } },
            400: { description: "Invalid Stripe event" }, 401: { description: "Missing or invalid Stripe signature" },
            404: { description: "Billing unavailable" }, 503: { description: "Stripe webhook unavailable" },
          },
        } }),
      },
      "/api/v1/billing/subscription": {
        GET: kernel.route(${renderAction(
					actions,
					'subscription',
					`async (_request, ports) => {
          if (!billingEnabled) {
            return new Response("Not found", { status: 404 });
          }

          const [row] = await ports.database.execute<Record<string, unknown>>({
            text: "SELECT plan, status, stripe_subscription_id, current_period_end FROM subscription${tenant ? ' WHERE tenant_id = $1' : ''} ORDER BY (status = 'canceled'), stripe_event_time DESC, id DESC LIMIT 1",
            params: ${tenant ? '[ports.established.tenant.id]' : '[]'},
          });

          return jsonResponse(row ?? { plan: "free", status: "none" });
        }`,
				)}, { auth: "required", openApi: {
          summary: "Read the billing subscription",
          responses: { 200: { description: "Current subscription or free plan", content: { "application/json": { schema: { type: "object" } } } }, 404: { description: "Billing unavailable" } },
        } }),
      },
    };
  }${actions ? '' : ',\n};\n\nexport default billingModule;'}
`;

	return { support, routes, verify };
}

function renderBillingModule(plan: StarterFeaturePlan): string {
	const { support, routes } = renderBillingParts(plan);

	return support + routes;
}

function renderBillingHttp(plan: StarterFeaturePlan): RenderedHttpFeature | null {
	if (!plan.layers.extras.billing) {
		return null;
	}

	const actions = new ControllerActions('BillingController');

	const { support, routes, verify } = renderBillingParts(plan, actions);

	const construction = `  constructor(private readonly billingEnabled: boolean, private readonly secret: string | undefined) {}

  readonly verifyStripeTenant: VerifiedTenantResolver = ${verify.replace('=> {', '=> {\n    const { billingEnabled, secret } = this;\n')};`;

	const controllerSupport = support
		.replace(
			'import type { AppModule, ModuleRouteContext } from "@getstrata/bootstrap/contracts";\n',
			'',
		)
		.replace('import { APPLICATION_BILLING } from "@getstrata/bootstrap/application";\n', '');

	return {
		files: {
			'http/controllers/BillingController.ts':
				controllerSupport +
				'import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";\n\n' +
				actions.render(construction, ['billingEnabled']),
		},
		api: { name: 'billingApiRoutes', source: routes },
	};
}

export {
	billingMigrationName,
	renderApplyStripeWebhook,
	renderBillingHttp,
	renderBillingMigration,
	renderBillingModule,
};
