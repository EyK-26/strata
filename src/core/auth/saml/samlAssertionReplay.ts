import type { SqlStatement } from '../../database/driverPorts';
import { isUniqueConstraintError } from '../../database/errors';
import type { DatabaseSession, TransactionSession } from '../../database/session';
import { IdentityProviderError } from '../identityProviderError';

interface SamlAssertionReplayStore {
	consume(assertionId: string): Promise<void>;
}

/** Also caps the validity of accepted bearer confirmations, including clock skew. */
const REPLAY_RETENTION_MS = 60 * 60 * 1000;

type ReplayConnection = Readonly<{
	execute: (statement: SqlStatement) => Promise<unknown>;
}>;

type ReplayTransaction = (work: (connection: ReplayConnection) => Promise<void>) => Promise<void>;

async function consumeSqlAssertion(run: ReplayTransaction, assertionId: string): Promise<void> {
	try {
		await run(async ({ execute }) => {
			await execute({
				text: `INSERT INTO auth_saml_assertions (assertion_id, consumed_at) VALUES ($1, $2)`,
				params: [assertionId, new Date().toISOString()],
			});
			await execute({
				text: `DELETE FROM auth_saml_assertions WHERE consumed_at < $1`,
				params: [new Date(Date.now() - REPLAY_RETENTION_MS).toISOString()],
			});
		});
	} catch (error) {
		if (isUniqueConstraintError(error)) {
			throw new IdentityProviderError('request-correlation', 'SAML assertion replay detected.');
		}

		throw error;
	}
}

/** The canonical path receives its exact live invocation selection. */
function createSqlSamlAssertionReplayStore(
	selected: DatabaseSession | TransactionSession,
): SamlAssertionReplayStore {
	return Object.freeze({
		consume: (assertionId: string) =>
			consumeSqlAssertion(
				(work) =>
					selected.transaction((child) =>
						work({ execute: (statement) => child.execute(statement) }),
					),
				assertionId,
			),
	});
}

export type { SamlAssertionReplayStore };
export { createSqlSamlAssertionReplayStore, REPLAY_RETENTION_MS };
