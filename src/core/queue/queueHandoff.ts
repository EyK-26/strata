import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { copyApplicationConfig } from '../config/configSnapshot';
import type { ExecutionActor, TenantRef } from '../contracts/application';
import { normalizeExecutionEnvelope } from '../runtime/executionContext';

import type { Job, QueueDispatcher } from './index';
import type { JobRegistry } from './jobRegistry';
import type { QueueJobEnvelope } from './jobRunner';

interface QueueIdentity {
	readonly actor: ExecutionActor;
	readonly tenant?: TenantRef;
}

interface QueueHandoff {
	/** Privileged composition capability: callers must already trust the supplied identity. */
	seal(name: string, payload: object, identity: QueueIdentity): string;
	/** Verify before entering application.invoke or constructing a job. */
	verify(job: QueueJobEnvelope): QueueIdentity;
}

class QueueHandoffError extends TypeError {
	readonly code = 'QUEUE_HANDOFF_INVALID';
	constructor() {
		super('Queue handoff is invalid for this job/application.');
	}
}

const MAX_HANDOFF_BYTES = 32768;

function payloadHash(payload: object): string {
	return createHash('sha256')
		.update(
			JSON.stringify(copyApplicationConfig(payload), (_key, value) =>
				value && typeof value === 'object' && !Array.isArray(value)
					? Object.fromEntries(
							Object.keys(value)
								.sort()
								.map((key) => [key, value[key]]),
						)
					: value,
			),
		)
		.digest('hex');
}

/** Validates as well as copies, so it accepts decoded handoff data as well as typed identities. */
function snapshotIdentity(identity: unknown): QueueIdentity {
	const data = copyApplicationConfig(identity);

	if (
		!data ||
		typeof data !== 'object' ||
		Array.isArray(data) ||
		Object.keys(data).some((field) => field !== 'actor' && field !== 'tenant')
	) {
		throw new TypeError('Queue identity must contain only actor and tenant data.');
	}

	const envelope = normalizeExecutionEnvelope({ kind: 'job', ...data });

	return Object.freeze({
		actor: envelope.actor,
		...(envelope.tenant ? { tenant: envelope.tenant } : {}),
	});
}

/**
 * Handoffs sealed before 7.0 carried the whole tenant (`{ id, slug, metadata, ... }`). Their
 * signature has already been checked, so keep only the tenant id, which is all an execution
 * envelope carries now; the worker resolves the rest. Anything that is not such a record is
 * left for snapshotIdentity to reject.
 */
function withTenantRef(identity: unknown): unknown {
	if (
		!identity ||
		typeof identity !== 'object' ||
		Array.isArray(identity) ||
		!('tenant' in identity)
	) {
		return identity;
	}

	const { tenant } = identity;

	if (!tenant || typeof tenant !== 'object' || Array.isArray(tenant) || !('id' in tenant)) {
		return identity;
	}

	return { ...identity, tenant: { id: tenant.id } };
}

/**
 * Keys and audience are supplied by application assembly, never read from job data or ambient state.
 * A handoff is an authenticated identity snapshot, replayable for at-least-once retry/recovery.
 * It does not provide revocation freshness or a single-delivery guarantee. Rotate keys to invalidate it.
 */
function createQueueHandoff(options: {
	readonly key: Uint8Array;
	readonly audience: string;
}): QueueHandoff {
	if (!(options.key instanceof Uint8Array) || options.key.byteLength < 32) {
		throw new TypeError('Queue handoff requires at least 32 key bytes.');
	}

	if (
		typeof options.audience !== 'string' ||
		!options.audience.trim() ||
		options.audience.length > 256
	) {
		throw new TypeError('Queue handoff requires a bounded application audience.');
	}

	const key = Buffer.from(options.key);

	const audience = options.audience;

	const sign = (body: string) => createHmac('sha256', key).update(body).digest();

	return Object.freeze<QueueHandoff>({
		seal(name, payload, identity) {
			if (typeof name !== 'string' || !name || name.length > 256) {
				throw new TypeError('Invalid handoff job name.');
			}

			const body = Buffer.from(
				JSON.stringify({
					version: 1,
					audience,
					name,
					payloadHash: payloadHash(payload),
					identity: snapshotIdentity(identity),
				}),
			).toString('base64url');

			const token = `${body}.${sign(body).toString('base64url')}`;

			if (token.length > MAX_HANDOFF_BYTES) {
				throw new TypeError('Queue handoff is too large.');
			}

			return token;
		},
		verify(job) {
			try {
				const token = job.handoff;

				if (typeof token !== 'string' || token.length > MAX_HANDOFF_BYTES) {
					throw new TypeError('Invalid queue handoff.');
				}

				const [body, encodedSignature, ...extra] = token.split('.');

				if (
					body === undefined ||
					encodedSignature === undefined ||
					extra.length > 0 ||
					![body, encodedSignature].every((piece) => /^[A-Za-z0-9_-]+$/.test(piece))
				) {
					throw new TypeError('Malformed queue handoff.');
				}

				const signature = Buffer.from(encodedSignature, 'base64url');

				const expected = sign(body);

				if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
					throw new TypeError('Untrusted queue handoff.');
				}

				const parsed: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));

				// A non-object body becomes {}, which fails the exact field check below.
				const decoded: Record<string, unknown> =
					parsed && typeof parsed === 'object' && !Array.isArray(parsed)
						? Object.fromEntries(Object.entries(parsed))
						: {};

				if (
					Object.keys(decoded).sort().join(',') !== 'audience,identity,name,payloadHash,version' ||
					decoded.version !== 1 ||
					decoded.audience !== audience ||
					decoded.name !== job.name ||
					decoded.payloadHash !== payloadHash(job.payload)
				) {
					throw new TypeError('Queue handoff does not match this job/application.');
				}

				return snapshotIdentity(withTenantRef(decoded.identity));
			} catch {
				throw new QueueHandoffError();
			}
		},
	});
}

/** Capture identity data only; no request scope, signal, database session or resolver survives dispatch. */
function createIdentityQueue(
	queue: QueueDispatcher,
	registry: JobRegistry,
	handoff: QueueHandoff,
	identity: QueueIdentity,
): QueueDispatcher {
	const captured = snapshotIdentity(identity);

	return Object.freeze({
		async dispatch<TPayload extends object>(job: Job<TPayload>, payload: TPayload): Promise<void> {
			const name = registry.resolveName(job);

			if (!name) {
				throw new Error('Job is not registered with the queue worker registry.');
			}

			const snapshot = copyApplicationConfig(payload) as TPayload;

			await queue.dispatch(job, snapshot, { handoff: handoff.seal(name, snapshot, captured) });
		},
	});
}

export type { QueueHandoff, QueueIdentity };
export { createIdentityQueue, createQueueHandoff, QueueHandoffError };
