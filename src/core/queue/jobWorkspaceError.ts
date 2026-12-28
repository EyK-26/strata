/**
 * A queue job's workspace could not be established, so the job was never constructed.
 *
 * `permanent` failures (no such workspace, a resolver answering for another id, no resolver
 * configured) cannot succeed on retry and are recorded as failed jobs at once. A resolver
 * that throws is treated as a temporary lookup failure and retried within the queue's
 * retry policy before it is recorded.
 */
class QueueJobWorkspaceError extends Error {
	readonly code = 'QUEUE_JOB_WORKSPACE_UNRESOLVED';

	constructor(
		message: string,
		readonly permanent: boolean,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = 'QueueJobWorkspaceError';
	}
}

export { QueueJobWorkspaceError };
