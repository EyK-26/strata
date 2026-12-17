import { enableTenantRlsSql } from '../../../src/core/tenant/enableTenantRls.ts';

import { ControllerActions, renderAction, type RenderedHttpFeature } from './controllerActions.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';
import { SQL_COLUMNS } from './renderMigrations.ts';

function webhookMigrationName(plan: StarterFeaturePlan): string | null {
	const layers = plan.layers;

	if (!layers.extras.webhooks) {
		return null;
	}

	return '0002_webhooks_schema';
}

function billingMigrationName(plan: StarterFeaturePlan): string | null {
	const layers = plan.layers;

	if (!layers.extras.billing) {
		return null;
	}

	return layers.extras.webhooks ? '0003_billing_schema' : '0002_billing_schema';
}

function renderFileMigration(
	name: string,
	upSql: string[],
	downSql: string[],
	columnCleanup?: { table: string; column: string },
): string {
	const upCalls = upSql.map((sql) => `    await db.unsafe(${JSON.stringify(sql)});`).join('\n');

	const downCalls = downSql.map((sql) => `    await db.unsafe(${JSON.stringify(sql)});`).join('\n');

	const schemaImport = columnCleanup
		? 'import { Schema } from "@getstrata/core/database/schema";\n'
		: '';

	const dropColumn = columnCleanup
		? `\n    await Schema.run(db, "pgsql", schema => {
      schema.table(${JSON.stringify(columnCleanup.table)}, table => {
        table.dropColumn(${JSON.stringify(columnCleanup.column)});
      });
    });`
		: '';

	return `${schemaImport}import type { Migration } from "@getstrata/core/database/migrations/types";

const migration: Migration = {
  name: ${JSON.stringify(name)},

  async up(db) {
${upCalls}
  },

  async down(db) {
${downCalls}${dropColumn}
  },
};

export default migration;
`;
}

function renderWebhooksMigration(plan: StarterFeaturePlan): string | null {
	const name = webhookMigrationName(plan);

	if (!name) {
		return null;
	}

	const d = SQL_COLUMNS;

	return renderFileMigration(
		name,
		[
			`CREATE TABLE IF NOT EXISTS webhooks (
    id ${d.id},
    url ${d.text} NOT NULL,
    secret ${d.text} NOT NULL,
    events ${d.defaultText} NOT NULL DEFAULT '*',
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at ${d.timestamp}
  )`,
			`CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id ${d.id},
    webhook_id INTEGER NOT NULL,
    event ${d.keyText} NOT NULL,
    payload JSONB NOT NULL,
    response_status INTEGER,
    attempt INTEGER NOT NULL DEFAULT 1,
    error ${d.text},
    created_at ${d.timestamp}
  )`,
		],
		['DROP TABLE IF EXISTS webhook_deliveries CASCADE', 'DROP TABLE IF EXISTS webhooks CASCADE'],
	);
}

function renderBillingMigration(plan: StarterFeaturePlan): string | null {
	const name = billingMigrationName(plan);

	if (!name) {
		return null;
	}

	const d = SQL_COLUMNS;

	const tenancyOn = plan.decisions.tenantTable;

	const up: string[] = [];

	if (tenancyOn) {
		up.push(`ALTER TABLE tenant ADD COLUMN stripe_customer_id ${d.keyText}`);
	}

	const tenantColumn = tenancyOn ? `\n    tenant_id INTEGER NOT NULL,` : '';

	up.push(`CREATE TABLE IF NOT EXISTS subscription (
    id ${d.id},${tenantColumn}
    stripe_subscription_id ${d.keyText} UNIQUE,
    plan ${d.defaultText} NOT NULL DEFAULT 'free',
    status ${d.defaultText} NOT NULL DEFAULT 'active',
    current_period_end ${d.timestampNull},
    created_at ${d.timestamp},
    updated_at ${d.timestamp}
  )`);

	if (plan.decisions.rls) {
		up.push(enableTenantRlsSql('subscription'));
	}

	const eventTenant = tenancyOn ? `\n    tenant_id INTEGER,` : '';

	up.push(`CREATE TABLE IF NOT EXISTS stripe_webhook_event (
    id ${d.keyText} PRIMARY KEY,
    event_type ${d.keyText} NOT NULL,${eventTenant}
    processed_at ${d.timestamp}
  )`);
	const down = [
		'DROP TABLE IF EXISTS stripe_webhook_event CASCADE',
		'DROP TABLE IF EXISTS subscription CASCADE',
	];

	return renderFileMigration(
		name,
		up,
		down,
		tenancyOn ? { table: 'tenant', column: 'stripe_customer_id' } : undefined,
	);
}

function sqlParams(count: number): string {
	return Array.from({ length: count }, (_, index) => `$${index + 1}`).join(', ');
}

function renderDispatchOutboundWebhookJob(): string {
	const values = sqlParams(6);

	return `import { createHash } from "node:crypto";
import type { DatabaseSession, TransactionSession } from "@getstrata/core/database/session";
import { Job, type JobContext } from "@getstrata/core/queue";
import { safeFetch } from "@getstrata/core/security/safeFetch";
import { webhookSignatureHeaderValue } from "@getstrata/core/security/webhookSignature";

/**
 * The queued message names the subscription. The worker loads its URL and secret when the
 * attempt runs, so neither is copied into queue storage or failed_job rows.
 */
interface DispatchOutboundWebhookPayload {
  webhookId: number;
  event: string;
  body: string;
  /** One id per delivery, kept across retries so receivers can deduplicate. */
  deliveryId: string;
  allowPrivate: boolean;
  signatureHeader: string;
}

type WebhookDatabase = DatabaseSession | TransactionSession;

type WebhookSession = <T>(work: (database: WebhookDatabase) => Promise<T>) => Promise<T>;

type QueuedPayload = Readonly<Partial<Record<keyof DispatchOutboundWebhookPayload, unknown>>>;

function readPayload(payload: QueuedPayload, jobId: string): DispatchOutboundWebhookPayload {
  const { webhookId, event, body, deliveryId, allowPrivate, signatureHeader } = payload;

  if (
    typeof webhookId !== "number" || !Number.isSafeInteger(webhookId) || webhookId <= 0 ||
    typeof event !== "string" || !event ||
    typeof body !== "string" ||
    (deliveryId !== undefined && typeof deliveryId !== "string") ||
    typeof signatureHeader !== "string" || !signatureHeader
  ) {
    throw new TypeError("Invalid webhook.dispatch payload.");
  }

  return {
    webhookId,
    event,
    body,
    // Messages queued before delivery ids existed (they also carried url and secret, which are
    // ignored) get an id derived from the queue job id, which every retry of that job shares.
    deliveryId: deliveryId ?? \`legacy-\${createHash("sha256").update(jobId).digest("hex").slice(0, 32)}\`,
    allowPrivate: allowPrivate === true,
    signatureHeader,
  };
}

function webhookSession(context: JobContext | undefined): WebhookSession {
  if (context?.withTenantDatabase) {
    const tenantDatabase = context.withTenantDatabase;

    return (work) => tenantDatabase(work);
  }

  const database = context?.database;

  if (!database) {
    throw new Error("Webhook delivery requires an owned queue invocation.");
  }

  return (work) => work(database);
}

class DispatchOutboundWebhookJob extends Job<DispatchOutboundWebhookPayload> {
  static override readonly jobName = "webhook.dispatch";

  override async handle(queued: DispatchOutboundWebhookPayload, context?: JobContext): Promise<void> {
    const session = webhookSession(context);

    const payload = readPayload(queued, context?.jobId ?? "");

    const [hook] = await session((database) =>
      database.execute<{ url: string; secret: string; active: number | boolean }>({
        text: "SELECT url, secret, active FROM webhooks WHERE id = $1",
        params: [payload.webhookId],
      }),
    );

    let responseStatus: number | null = null;

    let error: string | null = null;

    let failure: Error | undefined;

    if (!hook?.active) {
      // A removed or deactivated subscription receives nothing; the attempt is recorded once.
      error = "Webhook subscription is inactive or was removed.";
    } else {
      try {
        const response = await safeFetch(
          hook.url,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [payload.signatureHeader]: webhookSignatureHeaderValue({
                secret: hook.secret,
                body: payload.body,
                id: payload.deliveryId,
                timestamp: Math.floor(Date.now() / 1000),
              }),
            },
            body: payload.body,
            signal: context?.signal,
          },
          {
            timeoutMs: 10_000,
            maxRedirects: 0,
            allowPrivate: payload.allowPrivate,
            allowHttp: payload.allowPrivate,
          },
        );

        responseStatus = response.status;

        if (!response.ok) {
          error = \`HTTP \${response.status}\`;
          failure = new Error(error);
        }

        // Only the status is needed. Explicit cancellation releases safeFetch's
        // transport/body deadline even when the receiver sends an unread body.
        await response.body?.cancel();
      } catch (caught) {
        error = caught instanceof Error ? caught.message : "webhook dispatch failed";
        failure = caught instanceof Error ? caught : new Error(error, { cause: caught });
      }
    }

    try {
      await session((database) =>
        database.execute({
          text: "INSERT INTO webhook_deliveries (webhook_id, event, payload, response_status, attempt, error) VALUES (${values})",
          params: [payload.webhookId, payload.event, payload.body, responseStatus, context?.attempt ?? 1, error],
        }),
      );
    } catch (recordingFailure) {
      if (failure) {
        throw new AggregateError([failure, recordingFailure], \`Webhook delivery failed: \${failure.message}; recording also failed.\`, { cause: failure });
      }

      throw recordingFailure;
    }

    // Every transport/non-2xx failure uses the selected queue's bounded retry
    // and terminal recovery policy. Delivery remains at-least-once.
    if (failure) {
      throw failure;
    }
  }
}

export default DispatchOutboundWebhookJob;
export type { DispatchOutboundWebhookPayload };
`;
}

function renderDispatchWebhook(): string {
	return `import type { ModuleRouteContext } from "@getstrata/bootstrap/contracts";
import { APPLICATION_QUEUE, APPLICATION_WEBHOOKS } from "@getstrata/bootstrap/application";
import type { DatabaseSession, TransactionSession } from "@getstrata/core/database/session";
import type { QueueDispatcher } from "@getstrata/core/queue";
import DispatchOutboundWebhookJob from "../jobs/dispatchOutboundWebhookJob.ts";

interface WebhookPorts {
  database: DatabaseSession | TransactionSession;
  queue: QueueDispatcher;
  options: Readonly<{ allowPrivate: boolean; signatureHeader: string }>;
}

/**
 * Resolves the queue and webhook options once, when a route factory runs:
 *
 *   const webhooks = webhookDispatchPorts(context);
 *   // in a handler, after the domain write commits:
 *   await dispatchWebhook({ ...webhooks, database: ports.database }, "order.created", { id });
 */
export function webhookDispatchPorts({ dependencies }: Pick<ModuleRouteContext, "dependencies">): Omit<WebhookPorts, "database"> {
  return Object.freeze({
    queue: dependencies.container.resolve(APPLICATION_QUEUE),
    options: dependencies.container.resolve(APPLICATION_WEBHOOKS),
  });
}

/**
 * Call after commit; choose a public payload explicitly, excluding account credentials.
 * Each matching subscription gets one queued delivery that carries only its id: the worker
 * reads the URL and signing secret when it sends.
 */
export async function dispatchWebhook({ database, queue, options }: WebhookPorts, event: string, data: unknown): Promise<void> {
  if (!event.trim()) {
    throw new Error("A webhook event name is required.");
  }

  const body = JSON.stringify({ event, data });

  const hooks = await database.execute<{
    id: number;
    active: number | boolean;
    events: string;
  }>({ text: "SELECT id, active, events FROM webhooks", params: [] });

  for (const hook of hooks) {
    if (!hook.active || (hook.events !== "*" && hook.events !== event)) {
      continue;
    }

    await queue.dispatch(new DispatchOutboundWebhookJob(), {
      webhookId: hook.id,
      event,
      body,
      deliveryId: crypto.randomUUID(),
      allowPrivate: options.allowPrivate,
      signatureHeader: options.signatureHeader,
    });
  }
}
`;
}

function renderApplyStripeWebhook(): string {
	return `import type { BusinessRequestPorts } from "@getstrata/bootstrap/persistenceContracts";

interface StripeWebhookEvent {
  id: string;
  type: string;
  data?: { object?: Record<string, unknown> };
}

/** A signed body is applied only when it is an event object with a string id and type. */
function isStripeWebhookEvent(value: unknown): value is StripeWebhookEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const { id, type, data } = value as Record<string, unknown>;

  return (
    typeof id === "string" && id.length > 0 && id.length <= 255 &&
    typeof type === "string" && type.length > 0 && type.length <= 255 &&
    (data === undefined || (typeof data === "object" && data !== null && !Array.isArray(data)))
  );
}

/**
 * Called once per Stripe event id, after the signature verifies, inside the transaction that
 * records the id in stripe_webhook_event. Throw to roll both back so Stripe retries. The
 * default does nothing. Plan and tenant updates belong here. Use the explicit ports to
 * establish a database policy from verified account data before writing tenant tables.
 */
async function applyStripeWebhook(_event: StripeWebhookEvent, _ports: BusinessRequestPorts): Promise<void> {
  return;
}

export type { StripeWebhookEvent };
export { applyStripeWebhook, isStripeWebhookEvent };
`;
}

function renderBillingParts(plan: StarterFeaturePlan, actions?: ControllerActions) {
	const tenancyOn = plan.decisions.tenantTable;

	const tenantPlaceholder = '$1';

	const subscriptionQuery = tenancyOn
		? `        const tenant = ports.established.tenant;

        if (!tenant) {
          return jsonResponse({ error: "Tenant context is required." }, { status: 500 });
        }

        const rows = await ports.database.execute<Record<string, unknown>>({
          text: "SELECT plan, status, stripe_subscription_id, current_period_end FROM subscription WHERE tenant_id = ${tenantPlaceholder} LIMIT 1",
          params: [tenant.id],
        });`
		: `        const rows = await ports.database.execute<Record<string, unknown>>({
          text: "SELECT plan, status, stripe_subscription_id, current_period_end FROM subscription LIMIT 1",
          params: [],
        });`;

	const support = `import type { AppModule, ModuleRouteContext } from "@getstrata/bootstrap/contracts";
import { jsonResponse } from "@getstrata/core/http/response";
import { verifyStripeWebhookSignature } from "@getstrata/core/security/stripeWebhook";
import { applyStripeWebhook, isStripeWebhookEvent } from "../../billing/applyStripeWebhook.ts";
import { APPLICATION_BILLING as STARTER_BILLING_OPTIONS_TOKEN } from "@getstrata/bootstrap/application";

`;

	const routes = `${
		actions
			? `export function billingApiRoutes(context: ModuleRouteContext): AppRouteMap {
    const { kernel, dependencies } = context;

    const { enabled, stripeSecret } = dependencies.container.get(STARTER_BILLING_OPTIONS_TOKEN);

    const controller = new BillingController(enabled, stripeSecret);`
			: `const billingModule: AppModule = {
  name: "billing",
  order: 40,
  routes({ kernel, dependencies }) {
    const {enabled:billingEnabled,stripeSecret:secret} = dependencies.container.get(STARTER_BILLING_OPTIONS_TOKEN);`
	}

    return {
      "/billing/webhooks/stripe": {
        POST: kernel.route(${renderAction(
					actions,
					'stripeWebhook',
					`async (request, ports) => {
          if (!billingEnabled) {
            return new Response("Not found", { status: 404 });
          }

          if (!secret) {
            return jsonResponse({ error: "STRIPE_WEBHOOK_SECRET is not set." }, { status: 503 });
          }

          const rawBody = await request.text();

          verifyStripeWebhookSignature(rawBody, request.headers.get("stripe-signature"), secret);
          let parsed: unknown;

          try {
            parsed = JSON.parse(rawBody);
          } catch {
            return jsonResponse({ error: "Invalid JSON." }, { status: 400 });
          }

          if (!isStripeWebhookEvent(parsed)) {
            return jsonResponse({ error: "Invalid Stripe event." }, { status: 400 });
          }

          const event = parsed;

          // Recording the event id and applying it commit together: a replay finds the id and is
          // acknowledged without applying again, and a failed apply leaves no record, so Stripe's
          // retry applies it.
          const applied = await ports.database.transaction(async (database) => {
            const recorded = await database.execute<{ recorded: number }>({
              text: "INSERT INTO stripe_webhook_event (id, event_type) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1 AS recorded",
              params: [event.id, event.type],
            });

            if (recorded.length === 0) {
              return false;
            }

            await applyStripeWebhook(event, { ...ports, database });

            return true;
          });

          return jsonResponse({ received: true, duplicate: !applied, id: event.id, type: event.type });
        }`,
				)}, { identity: true, csrf: "exempt" }),
      },
      "/api/v1/billing/subscription": {
        GET: kernel.route(${renderAction(
					actions,
					'subscription',
					`async (_request, ports) => {
          if (!billingEnabled) {
            return new Response("Not found", { status: 404 });
          }

${subscriptionQuery}

          const row = rows[0];

          if (!row) {
            return jsonResponse({ plan: "free", status: "none" });
          }

          return jsonResponse({
            plan: row.plan ?? "free",
            status: row.status ?? "none",
            stripe_subscription_id: row.stripe_subscription_id ?? null,
            current_period_end: row.current_period_end ?? null,
          });
        }`,
				)}, { auth: "required" }),
      },
    };
  }${actions ? '' : ',\n};\n\nexport default billingModule;'}
`;

	return { support, routes };
}

function renderBillingModule(plan: StarterFeaturePlan): string {
	const parts = renderBillingParts(plan);

	return parts.support + parts.routes;
}

export function renderBillingHttp(plan: StarterFeaturePlan): RenderedHttpFeature | null {
	if (!plan.layers.extras.billing) {
		return null;
	}

	const actions = new ControllerActions('BillingController');

	const parts = renderBillingParts(plan, actions);

	const construction = `  constructor(private readonly billingEnabled: boolean, private readonly secret: string | undefined) {}`;

	const support = parts.support
		.replace(
			'import type { AppModule, ModuleRouteContext } from "@getstrata/bootstrap/contracts";\n',
			'',
		)
		.replace(
			'import { APPLICATION_BILLING as STARTER_BILLING_OPTIONS_TOKEN } from "@getstrata/bootstrap/application";\n',
			'',
		);

	return {
		files: {
			'http/controllers/BillingController.ts':
				support +
				'import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";\n\n' +
				actions.render(construction, ['billingEnabled', 'secret']),
		},
		api: { name: 'billingApiRoutes', source: parts.routes },
	};
}

function githubOAuthEnabled(plan: StarterFeaturePlan): boolean {
	return Boolean(plan.decisions.github);
}

export {
	billingMigrationName,
	githubOAuthEnabled,
	renderApplyStripeWebhook,
	renderBillingMigration,
	renderBillingModule,
	renderDispatchOutboundWebhookJob,
	renderDispatchWebhook,
	renderWebhooksMigration,
	webhookMigrationName,
};
