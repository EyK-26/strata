/**
 * The fixed inputs scripts/capture-legacy-queue-messages.ts dispatches with a released version.
 * Changing anything here invalidates every captured fixture: recapture them all.
 */
const LEGACY_QUEUE_KEY = new Uint8Array(32).fill(7);

const LEGACY_QUEUE_AUDIENCE = 'strata-legacy-fixture';

const LEGACY_QUEUE_JOB = 'legacy.report';

/** Nested and unsorted keys exercise the payload hash's canonical ordering. */
const LEGACY_QUEUE_PAYLOAD = { n: 1, nested: { b: 2, a: 1 } };

const LEGACY_QUEUE_IDENTITIES = {
	system: { actor: { kind: 'system', policy: 'fixture.legacy-report' } },
	'principal-with-tenant': {
		actor: { kind: 'principal', claims: { sub: 7, role: 'member' } },
		tenant: { id: 2, slug: 'two', metadata: { plan: 'pro' } },
	},
} as const;

interface LegacyQueueFixture {
	version: string;
	/** Raw list element, by identity label. */
	lists: Record<string, string>;
	/** Raw stream `payload` field, by identity label. */
	streams: Record<string, string>;
}

export type { LegacyQueueFixture };
export {
	LEGACY_QUEUE_AUDIENCE,
	LEGACY_QUEUE_IDENTITIES,
	LEGACY_QUEUE_JOB,
	LEGACY_QUEUE_KEY,
	LEGACY_QUEUE_PAYLOAD,
};
