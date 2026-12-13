import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import type { ScheduledTaskContext } from '@getstrata/core/scheduler/schedule';

const AUTH_CREDENTIAL_TABLES = ['auth_one_time_tokens', 'sessions', 'api_tokens'] as const;

const BATCH_SIZE = 1_000;

type AuthCredentialTable = (typeof AUTH_CREDENTIAL_TABLES)[number];

interface AuthCredentialPruningOptions {
	/** Use the separately validated operations invocation when RLS protects these tables. */
	readonly invoke?: PersistenceInvocation;
	readonly tables: readonly AuthCredentialTable[];
}

function createAuthCredentialPruner(
	options: AuthCredentialPruningOptions,
): (context: ScheduledTaskContext) => Promise<void> {
	const { invoke } = options;

	const tables = [...new Set(options.tables)];

	for (const table of tables) {
		if (!AUTH_CREDENTIAL_TABLES.includes(table)) {
			throw new TypeError('Unknown authentication credential table.');
		}
	}

	const statements = tables.map(
		(table) => `WITH expired AS (
	SELECT id FROM ${table}
	WHERE expires_at < LEAST($1::timestamptz, NOW())
	ORDER BY expires_at, id
	LIMIT ${BATCH_SIZE}
	FOR UPDATE SKIP LOCKED
)
DELETE FROM ${table} AS credentials USING expired WHERE credentials.id = expired.id`,
	);

	return async (context) => {
		if (typeof invoke !== 'function') {
			throw new Error(
				'Authentication credential pruning requires the application operations database.',
			);
		}

		const cutoff = new Date(context.scheduledAt);

		context.signal.throwIfAborted();
		await context.assertOwnership();
		context.signal.throwIfAborted();

		await invoke(
			{
				kind: 'job',
				externalId: context.occurrenceId,
				signal: context.signal,
				actor: { kind: 'system', policy: 'auth.credential-prune' },
				metadata: { taskName: context.taskName },
			},
			({ database }) =>
				database.transaction(async (selected) => {
					for (const text of statements) {
						context.signal.throwIfAborted();
						await selected.execute({ text, params: [cutoff] });
					}

					context.signal.throwIfAborted();
				}),
		);
	};
}

export type { AuthCredentialPruningOptions };
export { createAuthCredentialPruner };
