import type { Application } from '../contracts/application';
import type { ServiceToken } from '../contracts/token';

import type { SqlStatement } from './driverPorts';
import {
	assertNoOwnedTransaction,
	assertOwnedSession,
	DATABASE_OWNERSHIP_TOKEN,
} from './ormInternal';
import type { DatabaseSession } from './session';
import { DATABASE_SESSION_TOKEN } from './tokens';

interface ReadOnlyObservationExecutor {
	execute<Row>(statement: SqlStatement): Promise<readonly Row[]>;
}

type ReadOnlyObservation = <T>(
	timeoutMs: number,
	work: (database: ReadOnlyObservationExecutor, remaining: () => number) => Promise<T>,
) => Promise<T>;

/** Observe through the application's main pool, or the operations pool that `operations` names. */
function createOwnedReadOnlyObservation(
	application: Application,
	operations?: ServiceToken<DatabaseSession>,
): ReadOnlyObservation {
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

				const configuredPool = owner.connections[operations ? 'operations' : 'main'];

				if (!configuredPool) {
					throw new TypeError('The database definition has no operations pool to observe.');
				}

				assertNoOwnedTransaction(
					{ app: owner.app, configuredPool },
					'SQL observations require an independent transaction.',
				);
				const database = scope.resolve(operations ?? DATABASE_SESSION_TOKEN);

				assertOwnedSession({ app: owner.app, configuredPool }, database);

				return database.transaction(
					async (child) => {
						await child.execute({
							text: "SELECT set_config('statement_timeout', $1, true)",
							params: [`${remaining()}ms`],
						});
						const result = await work(Object.freeze({ execute: child.execute }), remaining);

						remaining();

						return result;
					},
					{ acquisitionSignal: scope.context.signal, readOnly: true },
				);
			},
		);

		void actual.finally(() => clearTimeout(timer)).catch(() => {});

		return actual;
	};
}

export type { ReadOnlyObservation, ReadOnlyObservationExecutor };
export { createOwnedReadOnlyObservation };
