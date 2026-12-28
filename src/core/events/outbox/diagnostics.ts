/** Fixed diagnostics: provider messages, payloads and native SQL never enter storage. */
const failures = {
	attempts_exhausted: { message: 'The delivery attempt limit was exhausted.', permanent: true },
	listener_failed: { message: 'Durable listener execution failed.', permanent: false },
	invalid_event: { message: 'Stored event metadata is invalid.', permanent: true },
	invalid_payload: {
		message: 'Stored event payload is invalid or exceeds the configured bound.',
		permanent: true,
	},
	workspace_unresolved: { message: 'The event workspace could not be resolved.', permanent: true },
	lease_expired: { message: 'Outbox lease expired.', permanent: false },
	lease_lost: { message: 'Outbox ownership lost.', permanent: false },
	lease_renewal_failed: { message: 'Outbox lease renewal failed.', permanent: false },
} as const;

type DeliveryFailureCode = keyof typeof failures;

type DeliveryFailure = Readonly<{
	code: DeliveryFailureCode;
	message: string;
	permanent: boolean;
}>;

function deliveryFailure(code: DeliveryFailureCode): DeliveryFailure {
	return { code, ...failures[code] };
}

function isDeliveryFailureCode(value: unknown): value is DeliveryFailureCode {
	return typeof value === 'string' && Object.hasOwn(failures, value);
}

class PermanentOutboxFailure extends Error {
	readonly failure: DeliveryFailure;

	constructor(code: 'invalid_event' | 'invalid_payload' | 'workspace_unresolved') {
		const failure = deliveryFailure(code);

		super(failure.message);
		this.failure = failure;
	}
}

/**
 * The framework's own permanent failure carried by what a delivery threw, or undefined. Never
 * throws: a listener can throw a revoked proxy, which rejects even an `instanceof` check.
 */
function permanentOutboxFailure(error: unknown): DeliveryFailure | undefined {
	try {
		return error instanceof PermanentOutboxFailure ? error.failure : undefined;
	} catch {
		return undefined;
	}
}

export type { DeliveryFailure, DeliveryFailureCode };
export { deliveryFailure, isDeliveryFailureCode, PermanentOutboxFailure, permanentOutboxFailure };
