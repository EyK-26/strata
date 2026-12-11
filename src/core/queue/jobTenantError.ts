/**
 * A queue job's tenant could not be established, so the job was never constructed.
 *
 * `permanent` failures (no such tenant, a resolver answering for another id, no resolver
 * configured) cannot succeed on retry and are recorded as failed jobs at once. A resolver
 * that throws is treated as a temporary lookup failure and retried within the queue's
 * retry policy before it is recorded.
 */
class QueueJobTenantError extends Error {
	readonly code = 'QUEUE_JOB_TENANT_UNRESOLVED';

	constructor(
		message: string,
		readonly permanent: boolean,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = 'QueueJobTenantError';
	}
}

export { QueueJobTenantError };
