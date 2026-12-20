import { createHash, randomBytes } from 'node:crypto';

import type { SelectedSession } from '@getstrata/core/contracts/persistence';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { resolveFieldEncryptionKeyring } from '@getstrata/core/crypto/fieldEncryption';
import { BadRequestError, NotFoundError } from '@getstrata/core/errors/http';
import { Job, type JobContext, type QueueDispatcher } from '@getstrata/core/queue';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import { appUserAgent, webhookSignatureHeader } from '@getstrata/core/runtime/appKeyPrefix';
import { safeFetch } from '@getstrata/core/security/safeFetch';
import { assertSafeOutboundUrl } from '@getstrata/core/security/safeUrl';
import { webhookSignatureHeaderValue } from '@getstrata/core/security/webhookSignature';
import { currentTenantId } from '@getstrata/core/tenant/tenantContext';

export const APPLICATION_WEBHOOKS = createServiceToken<OutboundWebhooks>('starter.webhook.options');

const EVENT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;

const MAX_URL_LENGTH = 2048;

const DELIVERY_ID = /^[a-f0-9]{64}$/u;

interface WebhookDispatch {
	readonly id?: string;
	readonly webhookId?: number;
}

interface WebhookJobPayload {
	readonly webhookId: number;
	readonly event: string;
	readonly body: string;
	readonly deliveryId: string;
}

interface Subscription {
	readonly id: number;
	readonly url: string;
	readonly events: string;
	readonly created_at: Date;
}

interface Delivery {
	readonly delivery_id: string;
	readonly event: string;
	readonly response_status: number | null;
	readonly outcome: string;
	readonly attempted_at: Date;
}

function positiveId(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

export class DispatchOutboundWebhookJob extends Job<WebhookJobPayload> {
	static override readonly jobName = 'webhook.dispatch';

	override async handle(payload: WebhookJobPayload, context?: JobContext): Promise<void> {
		if (
			!positiveId(payload.webhookId) ||
			typeof payload.event !== 'string' ||
			!EVENT_NAME.test(payload.event) ||
			typeof payload.body !== 'string' ||
			typeof payload.deliveryId !== 'string' ||
			!DELIVERY_ID.test(payload.deliveryId)
		) {
			throw new TypeError('Invalid webhook.dispatch payload.');
		}

		if (!context) {
			throw new Error('Webhook delivery requires an owned queue invocation.');
		}

		await context.services.resolve(APPLICATION_WEBHOOKS).deliver(payload, context);
	}
}

/** Owns outbound subscription persistence and the transport policy shared by request and worker. */
export class OutboundWebhooks {
	readonly subscriptionInputSchema = {
		type: 'object',
		properties: {
			url: { type: 'string', format: 'uri', maxLength: MAX_URL_LENGTH },
			events: { anyOf: [{ const: '*' }, { type: 'string', pattern: EVENT_NAME.source }] },
		},
		required: ['url', 'events'],
	};
	readonly allowPrivate: boolean;
	readonly enabled: boolean;
	readonly #production: boolean;
	readonly #tenantScoped: boolean;
	readonly signatureHeader: string;
	readonly #userAgent: string;
	readonly #keyring: ReturnType<typeof resolveFieldEncryptionKeyring>;

	constructor(env: Readonly<Record<string, string | undefined>>) {
		this.#production = isProductionEnv(env);
		this.#tenantScoped = env.TENANCY_DRIVER === 'rls';
		this.allowPrivate = !this.#production && env.WEBHOOK_ALLOW_PRIVATE === 'true';
		this.enabled = env.FEATURE_WEBHOOKS === 'true';
		this.signatureHeader = webhookSignatureHeader(env).toLowerCase();

		if (this.enabled && !/^x-[a-z0-9._-]+$/u.test(this.signatureHeader)) {
			throw new TypeError('WEBHOOK_SIGNATURE_HEADER must be an x- prefixed HTTP field name.');
		}

		this.#userAgent = `${appUserAgent(env)} (webhooks)`;
		this.#keyring = this.enabled ? resolveFieldEncryptionKeyring(env) : null;
	}

	#tenantId(): number | null {
		return this.#tenantScoped ? currentTenantId() : null;
	}

	#tenantFilter(index: number): string {
		return this.#tenantScoped ? ` AND tenant_id = $${index}` : '';
	}

	async subscribe(
		database: SelectedSession,
		input: unknown,
	): Promise<Subscription & { signingSecret: string }> {
		if (!input || typeof input !== 'object' || !('url' in input) || !('events' in input)) {
			throw new BadRequestError('A webhook URL and event name are required.');
		}

		const { url, events } = input;

		if (
			typeof url !== 'string' ||
			url.length > MAX_URL_LENGTH ||
			typeof events !== 'string' ||
			(events !== '*' && !EVENT_NAME.test(events))
		) {
			throw new BadRequestError('Invalid webhook URL or event.');
		}

		const destination = assertSafeOutboundUrl(url, {
			production: this.#production,
			allowPrivate: this.allowPrivate,
			allowHttp: this.allowPrivate,
		});

		if (destination.hash) {
			throw new BadRequestError('Webhook URLs must not include a fragment.');
		}

		const keyring = this.#requireKeyring();

		const signingSecret = randomBytes(32).toString('base64url');

		const tenantId = this.#tenantId();

		const secret = keyring.encrypt(signingSecret, `webhook-${tenantId ?? 'app'}`);

		const [subscription] = await database.execute<Subscription>({
			text: `INSERT INTO webhooks(url, events, secret${tenantId === null ? '' : ', tenant_id'})
			VALUES($1, $2, $3${tenantId === null ? '' : ', $4'}) RETURNING id, url, events, created_at`,
			params:
				tenantId === null
					? [destination.href, events, secret]
					: [destination.href, events, secret, tenantId],
		});

		if (!subscription) {
			throw new Error('Webhook subscription could not be created.');
		}

		return { ...subscription, signingSecret };
	}

	list(database: SelectedSession, after: number): Promise<readonly Subscription[]> {
		const tenantId = this.#tenantId();

		return database.execute<Subscription>({
			text: `SELECT id, url, events, created_at FROM webhooks WHERE secret IS NOT NULL AND id > $1${this.#tenantFilter(2)} ORDER BY id LIMIT 100`,
			params: tenantId === null ? [after] : [after, tenantId],
		});
	}

	async remove(database: SelectedSession, id: number): Promise<void> {
		const tenantId = this.#tenantId();

		const rows = await database.execute<{ id: number }>({
			text: `UPDATE webhooks SET secret = NULL WHERE id = $1 AND secret IS NOT NULL${this.#tenantFilter(2)} RETURNING id`,
			params: tenantId === null ? [id] : [id, tenantId],
		});

		if (rows.length === 0) {
			throw new NotFoundError('Webhook subscription was not found.');
		}
	}

	diagnostics(database: SelectedSession, id: number): Promise<readonly Delivery[]> {
		const tenantId = this.#tenantId();

		return database.execute<Delivery>({
			text: `SELECT delivery_id, event, response_status, outcome, attempted_at FROM webhook_deliveries
			WHERE webhook_id = $1${this.#tenantFilter(2)} ORDER BY id DESC LIMIT 100`,
			params: tenantId === null ? [id] : [id, tenantId],
		});
	}

	async dispatch(
		database: SelectedSession,
		queue: QueueDispatcher,
		event: string,
		data: unknown,
		options: WebhookDispatch = {},
	): Promise<void> {
		if (!this.enabled) {
			return;
		}

		if (typeof event !== 'string' || !EVENT_NAME.test(event)) {
			throw new BadRequestError('Invalid webhook event name.');
		}

		const eventId = options.id ?? crypto.randomUUID();

		const webhookId = options.webhookId ?? null;

		const tenantId = this.#tenantId();

		const body = JSON.stringify({ event, data });

		if (Buffer.byteLength(body) > 32768) {
			throw new BadRequestError('Webhook body exceeds 32 KiB.');
		}

		const hooks = await database.execute<{ id: number }>({
			text: `SELECT id FROM webhooks WHERE secret IS NOT NULL AND
			(id = $2 OR ($2::INTEGER IS NULL AND (events = '*' OR events = $1)))${this.#tenantFilter(3)} ORDER BY id`,
			params: tenantId === null ? [event, webhookId] : [event, webhookId, tenantId],
		});

		if (webhookId !== null && hooks.length === 0) {
			throw new NotFoundError('Matching webhook subscription was not found.');
		}

		for (const hook of hooks) {
			const deliveryId = createHash('sha256')
				.update(JSON.stringify([tenantId, hook.id, event, eventId]))
				.digest('hex');

			await queue.dispatch(
				new DispatchOutboundWebhookJob(),
				{ webhookId: hook.id, event, body, deliveryId },
				{ immediate: true },
			);
		}
	}

	#requireKeyring() {
		if (!this.#keyring) {
			throw new Error('Outbound webhooks require KMS_ENCRYPTION_KEYRING.');
		}

		return this.#keyring.keyring;
	}

	async deliver(payload: WebhookJobPayload, context: JobContext): Promise<void> {
		if (!this.enabled) {
			return;
		}

		const tenantId = this.#tenantScoped ? context.tenant?.id : null;

		const database = context.database;

		const invoke =
			context.withTenantDatabase ??
			(database && (<T>(work: (selected: SelectedSession) => Promise<T>) => work(database)));

		if ((this.#tenantScoped && !tenantId) || !invoke) {
			throw new Error('Webhook delivery requires its verified database scope.');
		}

		const [hook] = await invoke((database: SelectedSession) =>
			database.execute<{ url: string; secret: string | null }>({
				text: `SELECT url, secret FROM webhooks WHERE id = $1${this.#tenantFilter(3)} AND NOT EXISTS (
				SELECT 1 FROM webhook_deliveries WHERE webhook_id = webhooks.id AND delivery_id = $2
				AND outcome IN ('delivered', 'removed')
			)`,
				params:
					tenantId == null
						? [payload.webhookId, payload.deliveryId]
						: [payload.webhookId, payload.deliveryId, tenantId],
			}),
		);

		if (!hook) {
			return;
		}

		const result = hook.secret
			? await this.#send(hook.url, hook.secret, payload, tenantId ?? null, context.signal)
			: { status: null, outcome: 'removed' };

		const values = [
			payload.webhookId,
			payload.deliveryId,
			payload.event,
			payload.body,
			result.status,
			result.outcome,
		];

		const failure =
			result.outcome === 'delivered' || result.outcome === 'removed'
				? undefined
				: new Error(
						`Webhook delivery failed: ${result.status ? `HTTP ${result.status}` : result.outcome}.`,
					);

		try {
			await invoke((database: SelectedSession) =>
				database.execute({
					text: `INSERT INTO webhook_deliveries (webhook_id, delivery_id, event, payload, response_status, outcome${tenantId == null ? '' : ', tenant_id'})
				VALUES ($1, $2, $3, $4, $5, $6${tenantId == null ? '' : ', $7'})`,
					params: tenantId == null ? values : [...values, tenantId],
				}),
			);
		} catch (error) {
			if (failure) {
				throw new AggregateError([failure, error], `${failure.message} Recording failed.`, {
					cause: failure,
				});
			}

			throw error;
		}

		if (failure) {
			throw failure;
		}
	}

	async #send(
		url: string,
		encryptedSecret: string,
		payload: WebhookJobPayload,
		tenantId: number | null,
		signal: AbortSignal,
	) {
		let secret: string;

		try {
			secret = this.#requireKeyring().decrypt(encryptedSecret, `webhook-${tenantId ?? 'app'}`);
		} catch {
			return { status: null, outcome: 'secret_unavailable' };
		}

		try {
			const response = await safeFetch(
				url,
				{
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						'user-agent': this.#userAgent,
						[this.signatureHeader]: webhookSignatureHeaderValue({
							secret,
							body: payload.body,
							id: payload.deliveryId,
							timestamp: Math.floor(Date.now() / 1000),
						}),
					},
					body: payload.body,
					signal,
				},
				{
					timeoutMs: 10000,
					maxRedirects: 0,
					production: this.#production,
					allowPrivate: this.allowPrivate,
					allowHttp: this.allowPrivate,
				},
			);

			await response.body?.cancel().catch(() => undefined);

			return { status: response.status, outcome: response.ok ? 'delivered' : 'http_error' };
		} catch {
			signal.throwIfAborted();

			return { status: null, outcome: 'transport_error' };
		}
	}
}
