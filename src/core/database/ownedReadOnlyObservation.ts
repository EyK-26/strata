import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '@getstrata/core/contracts/executionOwnership';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';

import {
	assertNoOwnedTransaction,
	assertOwnedSession,
	DATABASE_OWNERSHIP_TOKEN,
} from '#strata-orm-internal';

import { copyApplicationConfig } from '../config/configSnapshot';
import type { Application } from '../contracts/application';
import type { ServiceToken } from '../contracts/token';
import { createScopedPolicy } from '../tenant/scopedDatabasePolicy';

import type { DatabaseConnectionOptions, SqlStatement } from './driverPorts';
import type { DatabaseSession } from './session';
import { dialectFor, type SqlDialect } from './sqlDialects';

interface ReadOnlyObservationExecutor {
	readonly dialect: SqlDialect;
	execute<Row>(statement: SqlStatement): Promise<readonly Row[]>;
}

type ReadOnlyObservation = <T>(
	timeoutMs: number,
	work: (database: ReadOnlyObservationExecutor, remaining: () => number) => Promise<T>,
) => Promise<T>;

interface ReadOnlyObservationOptions {
	/** Trusted platform collector admission; never derived from request input. */
	readonly postgresPolicy?: 'bypass';
	readonly session?: ServiceToken<DatabaseSession>;
}

/** Compose from the same immutable connection selection as the application's bindings. */
function createOwnedReadOnlyObservation(
	application: Application,
	connection: string,
	options: DatabaseConnectionOptions,
	observationOptions: ReadOnlyObservationOptions = {},
): ReadOnlyObservation {
	if (!connection.trim()) {
		throw new TypeError('Read-only observation needs a connection name.');
	}

	// Rejects a driver this release cannot run before any observation starts.
	dialectFor(copyApplicationConfig(options).driver);

	const { postgresPolicy, session } = observationOptions;

	if (postgresPolicy !== undefined && postgresPolicy !== 'bypass') {
		throw new TypeError('Unsupported PostgreSQL observation policy.');
	}

	return <T>(
		timeoutMs: number,
		work: (database: ReadOnlyObservationExecutor, remaining: () => number) => Promise<T>,
	): Promise<T> => {
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
			throw new TypeError('SQL observation timeout must be between 1 and 5000 milliseconds.');
		}

		if (typeof work !== 'function') {
			throw new TypeError('SQL observation requires a callback.');
		}

		const deadline = performance.now() + timeoutMs;

		const timeout = new AbortController();

		const timeoutError = new Error('SQL observation timed out.');

		const timer = setTimeout(() => timeout.abort(timeoutError), timeoutMs);

		const remaining = () => {
			timeout.signal.throwIfAborted();
			const value = Math.floor(deadline - performance.now());

			if (value < 1) {
				throw timeoutError;
			}

			return value;
		};

		const actual = application.run(
			{
				kind: 'command',
				actor: { kind: 'system', policy: 'metrics.read-only' },
				signal: timeout.signal,
			},
			async (scope) => {
				const owner = scope.resolve(DATABASE_OWNERSHIP_TOKEN);

				const configuredPool = owner.connections[connection];

				if (!configuredPool) {
					throw new TypeError('Unknown read-only observation connection.');
				}

				assertNoOwnedTransaction(
					{ app: owner.app, configuredPool },
					'SQL observations require an independent transaction.',
				);
				const database = session
					? scope.resolve(session)
					: scope.resolve(DATABASE_SESSION_TOKEN).connection(connection);

				assertOwnedSession({ app: owner.app, configuredPool }, database);

				const ownership = scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN);

				return database.transaction(
					async (child) => {
						await child.execute({
							text: "SELECT set_config('statement_timeout', $1, true)",
							params: [`${remaining()}ms`],
						});
						await child.execute({ text: 'SET TRANSACTION READ ONLY', params: [] });
						const observe = (selected: typeof child) =>
							work(
								Object.freeze({ dialect: selected.dialect, execute: selected.execute }),
								remaining,
							);

						const result =
							postgresPolicy === 'bypass'
								? await createScopedPolicy(ownership, scope.context, database).run(
										child,
										{ kind: 'bypass' },
										observe,
									)
								: await observe(child);

						remaining();

						return result;
					},
					{ acquisitionSignal: scope.context.signal },
				);
			},
		);

		void actual.finally(() => clearTimeout(timer)).catch(() => {});

		return actual;
	};
}

export type { ReadOnlyObservation, ReadOnlyObservationExecutor, ReadOnlyObservationOptions };
export { createOwnedReadOnlyObservation };
