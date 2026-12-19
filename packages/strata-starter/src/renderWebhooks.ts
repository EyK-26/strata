import { ControllerActions, type RenderedHttpFeature } from './controllerActions.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';

function webhookMigrationName(plan: StarterFeaturePlan): string | null {
	return plan.layers.extras.webhooks ? '0002_webhooks_schema' : null;
}

function renderWebhooksMigration(plan: StarterFeaturePlan): string | null {
	const name = webhookMigrationName(plan);

	if (!name) {
		return null;
	}

	const tenant = plan.decisions.rls;

	return `import type { Migration } from "@getstrata/core/database/migrations/types";
import { Schema } from "@getstrata/core/database/schema";

const migration: Migration = {
  name: ${JSON.stringify(name)},
  async up(db) {
    await Schema.run(db, (schema) => {
      schema.create("webhooks", (table) => {
        table.id();${tenant ? '\n        table.foreignId("tenant_id", "integer").constrained("tenant");\n        table.unique(["tenant_id", "id"]);' : ''}
        table.text("url");
        table.text("events");
        table.text("secret").nullable();
        table.timestamp("created_at").defaultRaw("NOW()");
        table.partialIndex(${tenant ? '["tenant_id", "events", "id"]' : '["events", "id"]'}, "secret IS NOT NULL");
      });
      schema.create("webhook_deliveries", (table) => {
        table.bigId();${tenant ? '\n        table.integer("tenant_id");' : ''}
        table.foreignId("webhook_id", "integer").${tenant ? 'constrainedToTenant("webhooks")' : 'constrained("webhooks")'};
        table.string("delivery_id", 64);
        table.string("event", 128);
        table.text("payload");
        table.integer("response_status").nullable();
        table.string("outcome", 32);
        table.timestamp("attempted_at").defaultRaw("NOW()");
        table.check("outcome IN ('delivered', 'removed', 'http_error', 'transport_error', 'secret_unavailable')");
        table.index(${tenant ? '["tenant_id", "webhook_id", "id"]' : '["webhook_id", "id"]'});
        table.partialIndex(${tenant ? '["tenant_id", "webhook_id", "delivery_id"]' : '["webhook_id", "delivery_id"]'}, "outcome IN ('delivered', 'removed')");
      });${tenant ? '\n      schema.enableTenantRls("webhooks");\n      schema.enableTenantRls("webhook_deliveries");' : ''}
    });
  },
  async down(db, context) {
    await Schema.run(db, (schema) => {
      schema.dropIfEmpty("webhook_deliveries", context);
      schema.dropIfEmpty("webhooks", context);
    });
  },
};

export default migration;
`;
}

function renderDispatchOutboundWebhookJob(): string {
	return `export { DispatchOutboundWebhookJob as default } from "@getstrata/bootstrap/application";\n`;
}

function renderDispatchWebhook(): string {
	return `import { APPLICATION_WEBHOOKS } from "@getstrata/bootstrap/application";
import { CORE_QUEUE_TOKEN } from "@getstrata/core/contracts/serviceTokens";
import type { DurableListener } from "@getstrata/core/events/outbox";

/** Publish webhook.publish within the business transaction using { event, data }. */
export const webhookListener: DurableListener = {
  name: "webhook.publish",
  event: "webhook.publish",
  async handle(event, { database, services }) {
    const payload = event.payload;

    if (!payload || typeof payload !== "object" || !("event" in payload) || typeof payload.event !== "string") {
      throw new TypeError("Webhook publication requires an event name.");
    }

    await services.resolve(APPLICATION_WEBHOOKS).dispatch(
      database,
      services.resolve(CORE_QUEUE_TOKEN),
      payload.event,
      "data" in payload ? payload.data : null,
      { id: event.id },
    );
  },
};
`;
}

function renderWebhookHttp(plan: StarterFeaturePlan): RenderedHttpFeature | null {
	if (!plan.layers.extras.webhooks) {
		return null;
	}

	const actions = new ControllerActions('WebhookController');

	const list = actions.add(
		'list',
		`async (request, ports) => {
    const after = new URL(request.url).searchParams.get("after");

    return jsonResponse(await webhooks.list(ports.database, after === null ? 0 : positiveId(after)));
  }`,
	);

	const store = actions.add(
		'store',
		`async (request, ports) => {
    const input: unknown = await request.json().catch(() => null);

    const subscription = await webhooks.subscribe(ports.database, input);

    return jsonResponse(subscription, { status: 201, headers: { "cache-control": "no-store" } });
  }`,
	);

	const remove = actions.add(
		'remove',
		`async (request, ports) => {
    await webhooks.remove(ports.database, subscriptionId(request));

    return new Response(null, { status: 204 });
  }`,
	);

	const diagnostics = actions.add(
		'diagnostics',
		`async (request, ports) => {
    return jsonResponse(await webhooks.diagnostics(ports.database, subscriptionId(request)));
  }`,
	);

	const test = actions.add(
		'sendTest',
		`async (request, ports) => {
    await webhooks.dispatch(ports.database, queue, "webhook.test", { message: "Test delivery" }, {
      webhookId: subscriptionId(request),
    });

    return jsonResponse({ accepted: true }, { status: 202 });
  }`,
	);

	const controller = actions.render(
		`  constructor(private readonly webhooks: OutboundWebhooks, private readonly queue: QueueDispatcher) {}`,
		['webhooks', 'queue'],
	);

	return {
		files: {
			'http/controllers/WebhookController.ts': `import type { OutboundWebhooks } from "@getstrata/bootstrap/application";
import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
import { BadRequestError } from "@getstrata/core/errors/http";
import { jsonResponse } from "@getstrata/core/http/response";
import type { QueueDispatcher } from "@getstrata/core/queue";

function positiveId(value: unknown): number {
  const id = typeof value === "string" && /^\\d{1,10}$/u.test(value) ? Number(value) : 0;

  if (id < 1 || id > 2147483647) {
    throw new BadRequestError("Invalid webhook subscription id.");
  }

  return id;
}

function subscriptionId(request: Request): number {
  const params = "params" in request ? request.params : undefined;

  return positiveId(params && typeof params === "object" && "id" in params ? params.id : undefined);
}

${controller}`,
		},
		api: {
			name: 'webhookApiRoutes',
			source: `function webhookApiRoutes({ dependencies, kernel, services }: ModuleRouteContext): AppRouteDeclarations {
  const webhooks = dependencies.container.resolve(APPLICATION_WEBHOOKS);

  if (!webhooks.enabled) {
    return {};
  }

  const controller = new WebhookController(webhooks, services.queue);

  const policy = { auth: "required", ${plan.decisions.rls ? 'ability: "workspace:manage"' : 'admin: true'} } as const;

  return {
    "/api/v1/webhooks": {
      GET: kernel.route(${list}, policy),
      POST: kernel.route(${store}, policy),
    },
    "/api/v1/webhooks/:id": { DELETE: kernel.route(${remove}, policy) },
    "/api/v1/webhooks/:id/deliveries": { GET: kernel.route(${diagnostics}, policy) },
    "/api/v1/webhooks/:id/test": { POST: kernel.route(${test}, policy) },
  };
}`,
		},
	};
}

export {
	renderDispatchOutboundWebhookJob,
	renderDispatchWebhook,
	renderWebhookHttp,
	renderWebhooksMigration,
	webhookMigrationName,
};
