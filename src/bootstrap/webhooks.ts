import { createHash, randomBytes } from 'node:crypto';

import type { SelectedSession } from '#core/contracts/persistence';
import { createServiceToken } from '#core/contracts/token';
import { resolveFieldEncryptionKeyring, webhookPurpose } from '#core/crypto/fieldEncryption';
import { BadRequestError, NotFoundError } from '#core/errors/http';
import { Job, type JobContext, type QueueDispatcher } from '#core/queue/index';
import { isProductionEnv } from '#core/runtime/appEnv';
import { appUserAgent, webhookSignatureHeader } from '#core/runtime/appKeyPrefix';
import { safeFetch } from '#core/security/safeFetch';
import { assertSafeOutboundUrl } from '#core/security/safeUrl';
import { webhookSignatureHeaderValue } from '#core/security/webhookSignature';
import { currentWorkspaceId } from '#core/workspace/workspaceContext';

export const APPLICATION_WEBHOOKS = createServiceToken<OutboundWebhooks>('application.webhooks');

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
	readonly #workspaceScoped: boolean;
	readonly signatureHeader: string;
	readonly #userAgent: string;
	readonly #keyring: ReturnType<typeof resolveFieldEncryptionKeyring>;

	constructor(
		env: Readonly<Record<string, string | undefined>>,
		{ enabled, workspaces }: { readonly enabled: boolean; readonly workspaces: boolean },
	) {
		this.#production = isProductionEnv(env);
		this.#workspaceScoped = workspaces;
		this.allowPrivate = !this.#production && env.WEBHOOK_ALLOW_PRIVATE === 'true';
		this.enabled = enabled;
		this.signatureHeader = webhookSignatureHeader(env).toLowerCase();

		if (this.enabled && !/^x-[a-z0-9._-]+$/u.test(this.signatureHeader)) {
			throw new TypeError('WEBHOOK_SIGNATURE_HEADER must be an x- prefixed HTTP field name.');
		}

		this.#userAgent = `${appUserAgent(env)} (webhooks)`;
		this.#keyring = this.enabled ? resolveFieldEncryptionKeyring(env) : null;
	}

	#workspaceId(): number | null {
		return this.#workspaceScoped ? currentWorkspaceId() : null;
	}

	#workspaceFilter(index: number): string {
		return this.#workspaceScoped ? ` AND workspace_id = $${index}` : '';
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

		const workspaceId = this.#workspaceId();

		const secret = keyring.encrypt(signingSecret, webhookPurpose(workspaceId));

		const [subscription] = await database.execute<Subscription>({
			text: `INSERT INTO webhooks(url, events, secret${workspaceId === null ? '' : ', workspace_id'})
			VALUES($1, $2, $3${workspaceId === null ? '' : ', $4'}) RETURNING id, url, events, created_at`,
			params:
				workspaceId === null
					? [destination.href, events, secret]
					: [destination.href, events, secret, workspaceId],
		});

		if (!subscription) {
			throw new Error('Webhook subscription could not be created.');
		}

		return { ...subscription, signingSecret };
	}

	list(database: SelectedSession, after: number): Promise<readonly Subscription[]> {
		const workspaceId = this.#workspaceId();

		return database.execute<Subscription>({
			text: `SELECT id, url, events, created_at FROM webhooks WHERE secret IS NOT NULL AND id > $1${this.#workspaceFilter(2)} ORDER BY id LIMIT 100`,
			params: workspaceId === null ? [after] : [after, workspaceId],
		});
	}

	async remove(database: SelectedSession, id: number): Promise<void> {
		const workspaceId = this.#workspaceId();

		const rows = await database.execute<{ id: number }>({
			text: `UPDATE webhooks SET secret = NULL WHERE id = $1 AND secret IS NOT NULL${this.#workspaceFilter(2)} RETURNING id`,
			params: workspaceId === null ? [id] : [id, workspaceId],
		});

		if (rows.length === 0) {
			throw new NotFoundError('Webhook subscription was not found.');
		}
	}

	diagnostics(database: SelectedSession, id: number): Promise<readonly Delivery[]> {
		const workspaceId = this.#workspaceId();

		return database.execute<Delivery>({
			text: `SELECT delivery_id, event, response_status, outcome, attempted_at FROM webhook_deliveries
			WHERE webhook_id = $1${this.#workspaceFilter(2)} ORDER BY id DESC LIMIT 100`,
			params: workspaceId === null ? [id] : [id, workspaceId],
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

		const workspaceId = this.#workspaceId();

		const body = JSON.stringify({ event, data });

		if (Buffer.byteLength(body) > 32768) {
			throw new BadRequestError('Webhook body exceeds 32 KiB.');
		}

		const hooks = await database.execute<{ id: number }>({
			text: `SELECT id FROM webhooks WHERE secret IS NOT NULL AND
			(id = $2 OR ($2::INTEGER IS NULL AND (events = '*' OR events = $1)))${this.#workspaceFilter(3)} ORDER BY id`,
			params: workspaceId === null ? [event, webhookId] : [event, webhookId, workspaceId],
		});

		if (webhookId !== null && hooks.length === 0) {
			throw new NotFoundError('Matching webhook subscription was not found.');
		}

		for (const hook of hooks) {
			const deliveryId = createHash('sha256')
				.update(JSON.stringify([workspaceId, hook.id, event, eventId]))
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

		const workspaceId = this.#workspaceScoped ? context.workspace?.id : null;

		const database = context.database;

		const invoke =
			context.withWorkspaceDatabase ??
			(database && (<T>(work: (selected: SelectedSession) => Promise<T>) => work(database)));

		if ((this.#workspaceScoped && !workspaceId) || !invoke) {
			throw new Error('Webhook delivery requires its verified database scope.');
		}

		const [hook] = await invoke((database: SelectedSession) =>
			database.execute<{ url: string; secret: string | null }>({
				text: `SELECT url, secret FROM webhooks WHERE id = $1${this.#workspaceFilter(3)} AND NOT EXISTS (
				SELECT 1 FROM webhook_deliveries WHERE webhook_id = webhooks.id AND delivery_id = $2
				AND outcome IN ('delivered', 'removed')
			)`,
				params:
					workspaceId == null
						? [payload.webhookId, payload.deliveryId]
						: [payload.webhookId, payload.deliveryId, workspaceId],
			}),
		);

		if (!hook) {
			return;
		}

		const result = hook.secret
			? await this.#send(hook.url, hook.secret, payload, workspaceId ?? null, context.signal)
			: { status: null, outcome: 'removed' };

		const values = [
			payload.webhookId,
			payload.deliveryId,
			payload.event,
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
					text: `INSERT INTO webhook_deliveries (webhook_id, delivery_id, event, response_status, outcome${workspaceId == null ? '' : ', workspace_id'})
				VALUES ($1, $2, $3, $4, $5${workspaceId == null ? '' : ', $6'})`,
					params: workspaceId == null ? values : [...values, workspaceId],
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
		workspaceId: number | null,
		signal: AbortSignal,
	) {
		let secret: string;

		try {
			secret = this.#requireKeyring().decrypt(encryptedSecret, webhookPurpose(workspaceId));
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
