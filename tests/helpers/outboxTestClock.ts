import { jest } from 'bun:test';
import assert from 'node:assert/strict';

import type { ResourceSpec } from '@getstrata/core/contracts/application';
import { resourceService, type ServiceDeclaration } from '@getstrata/core/contracts/services';
import type { ServiceToken } from '@getstrata/core/contracts/token';
import type { RawPool, RawTransaction, SqlStatement } from '@getstrata/core/database/driverPorts';
import type { SQL } from 'bun';

import { postgresDialect } from '../../src/core/database/sqlDialects';

const clockProjection = `${postgresDialect.epochMillisecondsExpression()} AS now_ms`;

/** Freeze both lease clocks while exercising native SQL and listener scope checks. */
function createOutboxTestClock() {
	let now: number | undefined;

	async function hold<T>(admin: SQL, work: () => Promise<T>): Promise<T> {
		const [row] = await admin.unsafe<{ now_ms: string | number }[]>(`SELECT ${clockProjection}`);

		assert.ok(row, 'Expected PostgreSQL wall time');
		now = Number(row.now_ms);
		jest.useFakeTimers({
			toFake: ['performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
		});

		try {
			return await work();
		} finally {
			now = undefined;
			jest.useRealTimers();
		}
	}

	function operationsPool(
		bindings: readonly ServiceDeclaration[],
		observation?: { statements: number; checkouts: number },
	) {
		const declaration = bindings.find(
			(item) => item.token.name === 'core.database.pool.operations',
		);

		assert.ok(declaration?.kind === 'resource', 'Expected the native operations pool');
		const create = declaration.create as (...dependencies: unknown[]) => ResourceSpec<RawPool>;

		const observeTransaction = (raw: RawTransaction): RawTransaction => ({
			execute: <Row>(statement: SqlStatement) => {
				if (observation) {
					observation.statements++;
				}

				if (now === undefined || !statement.text.includes(clockProjection)) {
					return raw.execute<Row>(statement);
				}

				const bind = postgresDialect.placeholder(statement.params.length + 1);

				return raw.execute<Row>({
					text: statement.text.replace(clockProjection, `${bind}::bigint AS now_ms`),
					params: [...statement.params, now],
				});
			},
			savepoint: (work) => raw.savepoint((child) => work(observeTransaction(child))),
		});

		return resourceService(declaration.token as ServiceToken<RawPool>, {
			lifetime: 'application',
			dependencies: declaration.dependencies,
			create: (...dependencies) => {
				const resource = create(...dependencies);

				return {
					...resource,
					async open(signal) {
						const opened = await resource.open(signal);

						if (!opened.ok) {
							return opened;
						}

						const pool = opened.value;

						const observed: RawPool = {
							...pool,
							execute: <Row>(statement: SqlStatement, options?: { signal?: AbortSignal }) => {
								if (observation) {
									observation.statements++;
								}

								return pool.execute<Row>(statement, options);
							},
							async checkout(options) {
								if (observation) {
									observation.checkouts++;
								}

								const acquired = await pool.checkout(options);

								if (!acquired.ok) {
									return acquired;
								}

								const pin = acquired.value;

								return {
									ok: true,
									value: {
										...pin,
										begin: (work, options) =>
											pin.begin((selected) => work(observeTransaction(selected)), options),
									},
								};
							},
						};

						return { ok: true, value: observed };
					},
				};
			},
		});
	}

	return { hold, operationsPool };
}

export { createOutboxTestClock };
