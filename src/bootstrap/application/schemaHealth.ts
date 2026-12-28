/** Whether the database is the one this deployment was written for: what `/ready` asks. */

import type { createWorkspaceSchemaCheck } from '../databaseReadiness';
import { OPERATIONS_WORKSPACE_ACCESS_SQL } from '../operationsDatabase';

import type { Prepared } from './prepare';

/** True, or the reason the schema is not ready. */
export function schemaHealth(
	{ definition, migrated, persistence }: Prepared,
	inspectWorkspaceSchema: ReturnType<typeof createWorkspaceSchemaCheck> | undefined,
): (signal: AbortSignal) => Promise<true | string> {
	const { operations, run } = persistence;

	return async (signal) => {
		await operations?.(
			{ kind: 'command', actor: { kind: 'system', policy: 'http.operations-health' }, signal },
			({ database }) => database.execute({ text: OPERATIONS_WORKSPACE_ACCESS_SQL, params: [] }),
		);

		return run(
			{ kind: 'command', actor: { kind: 'system', policy: 'http.schema-health' }, signal },
			async ({ database }) => {
				if (!(await migrated(database))) {
					return 'The recorded migrations differ from the deployed migration files.';
				}

				const problems = (await inspectWorkspaceSchema?.(database)) ?? [];

				if (problems.length) {
					return `Workspace isolation is incomplete: ${problems.map(({ name, reason }) => `${name} ${reason}`).join('; ')}.`;
				}

				if (definition.health && !(await definition.health(database))) {
					return 'The health check of defineApplication returned false.';
				}

				return true;
			},
		);
	};
}
