import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { CORE_AUTH_TOKEN } from '#bootstrap/config';
import { AuthManager, GuestGuard } from '#core/auth/guard';
import { valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import type { AfterCommitModelListener } from '#core/database/definitions';
import { modelEffects } from '#core/database/definitions';
import { defineModel, field } from '#core/database/modelAuthoring';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';
import { errorResponse } from '#core/http/response';
import { webErrorResponse } from '#core/http/webErrorResponse';
import { Logger, runWithLogger } from '#core/logging/logger';
import { defaultSmtpTransport, MailDeliveryUnavailableError } from '#core/mail/mailer';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { type DatabaseInvocation, withBoundDatabase } from '../helpers/boundTableHarness';
import { enterTransport } from '../helpers/enterTransport';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { createMockDependencies } from '../unit/testHelpers';

const listener =
	createServiceToken<AfterCommitModelListener<{ value: number }>>('composition.created');

const effectsTable = defineTable<{ value: number }, 'value'>({
	name: 'effects',
	primaryKey: 'value',
	columns: ['value'],
});

class Effect extends defineModel({
	name: 'Effects',
	table: 'effects',
	primaryKey: 'value',
	fields: { value: field.number() },
}) {
	static $fillable = ['value'];
	static $timestamps = false;
}

const sql = (db: Pick<DatabaseSession, 'execute'>, text: string) =>
	db.execute<{ value: number }>({ text, params: [] });

async function fixture(
	work: (database: DatabaseSession, invoke: DatabaseInvocation, seen: unknown[]) => Promise<void>,
) {
	const seen: unknown[] = [];

	await withIsolatedPostgres(async (isolated) => {
		await withBoundDatabase(
			{
				definition: {
					main: isolatedConnection(isolated),
					models: [Effect],
					modelEffects: [modelEffects(Effect, [{ action: 'created', afterCommit: listener }])],
				},
				services: [
					valueService(listener, (row) => {
						seen.push(row.value);
					}),
				],
			},
			async (database, invoke) => {
				await sql(database, 'CREATE TABLE effects(value INTEGER UNIQUE)');
				await work(database, invoke, seen);
			},
		);
	}, 'b4_compose');
}

let previousMode: string | undefined;

beforeEach(() => {
	previousMode = process.env.FRONTEND_MODE;
	process.env.FRONTEND_MODE = 'react';
});
afterEach(() => restoreEnvVar('FRONTEND_MODE', previousMode));
describe('transaction composition', () => {
	test('afterCommit waits for the outer commit and discards rolled-back savepoint callbacks', async () =>
		fixture(async (database) => {
			const effects: string[] = [];

			await database.transaction(async (outer) => {
				await sql(outer, 'INSERT INTO effects VALUES (1)');
				outer.afterCommit(async () => {
					await database.transaction((child) => sql(child, 'INSERT INTO effects VALUES (2)'));
					effects.push('outer');
				});
				await expect(
					outer.transaction(async (child) => {
						child.afterCommit(() => {
							effects.push('rolled back');
						});
						throw new Error('savepoint failure');
					}),
				).rejects.toThrow('savepoint failure');
				await outer.transaction(async (child) => {
					child.afterCommit(() => {
						effects.push('nested');
					});
				});
				expect(effects).toEqual([]);
			});
			expect(effects).toEqual(['outer', 'nested']);
			expect(await sql(database, 'SELECT value FROM effects ORDER BY value')).toEqual([
				{ value: 1 },
				{ value: 2 },
			]);
		}));
	test('afterCommit never executes on outer rollback or SQL failure', async () =>
		fixture(async (database) => {
			let count = 0;

			for (const mode of ['outer', 'sql']) {
				await expect(
					database.transaction(async (outer) => {
						await outer.transaction(async (child) => {
							child.afterCommit(() => {
								count++;
							});
						});

						if (mode === 'sql') {
							await sql(outer, 'INSERT INTO missing_table VALUES (1)');
						}

						throw new Error(mode);
					}),
				).rejects.toThrow();
			}

			expect(count).toBe(0);
		}));
	test('afterCommit failure reports an error without reverting committed database effects', async () =>
		fixture(async (database) => {
			await expect(
				database.transaction(async (child) => {
					await sql(child, 'INSERT INTO effects VALUES (1)');
					child.afterCommit(() => {
						throw new Error('SMTP unavailable');
					});
				}),
			).rejects.toMatchObject({ code: 'DATABASE_POST_COMMIT_FAILED', data: 'committed' });
			expect(await sql(database, 'SELECT value FROM effects')).toEqual([{ value: 1 }]);
		}));
	test('explicit table writes use the selected transaction', async () =>
		fixture(async (database) => {
			await expect(
				database.transaction(async (child) => {
					await child.table(effectsTable).create({ value: 1 });
					throw new Error('rollback');
				}),
			).rejects.toThrow('rollback');
			expect(await sql(database, 'SELECT * FROM effects')).toEqual([]);
		}));
	test('a caught nested failure rolls back its writes and events only', async () =>
		fixture(async (database, _invoke, seen) => {
			await database.transaction(async (outer) => {
				await sql(outer, 'INSERT INTO effects VALUES (1)');
				await expect(
					outer.transaction(async (child) => {
						await child.model(Effect).create({ value: 2 });
						throw new Error('observer failed');
					}),
				).rejects.toThrow('observer failed');
				await outer.transaction((child) => child.model(Effect).create({ value: 3 }));
				expect(seen).toEqual([]);
			});
			expect(await sql(database, 'SELECT value FROM effects ORDER BY value')).toEqual([
				{ value: 1 },
				{ value: 3 },
			]);
			expect(seen).toEqual([3]);
		}));
	test('outer rollback discards successful savepoint writes and events', async () =>
		fixture(async (database, _invoke, seen) => {
			await expect(
				database.transaction(async (outer) => {
					await outer.transaction((child) => child.model(Effect).create({ value: 1 }));
					throw new Error('outer failure');
				}),
			).rejects.toThrow('outer failure');
			expect(await sql(database, 'SELECT * FROM effects')).toEqual([]);
			expect(seen).toEqual([]);
		}));
	test('a nested SQL error leaves the outer transaction usable', async () =>
		fixture(async (database) => {
			await database.transaction(async (outer) => {
				await sql(outer, 'INSERT INTO effects VALUES (1)');
				await expect(
					outer.transaction(async (child) => {
						await sql(child, 'INSERT INTO effects VALUES (2)');
						await sql(child, 'INSERT INTO effects VALUES (1)');
					}),
				).rejects.toThrow();
				await sql(outer, 'INSERT INTO effects VALUES (3)');
			});
			expect(await sql(database, 'SELECT value FROM effects ORDER BY value')).toEqual([
				{ value: 1 },
				{ value: 3 },
			]);
		}));
	test('rejects concurrent sibling savepoints without corrupting the first', async () =>
		fixture(async (database) => {
			await database.transaction(async (outer) => {
				let unblock!: () => void;

				const blocked = new Promise<void>((resolve) => {
					unblock = resolve;
				});

				const first = outer.transaction(async (child) => {
					await blocked;
					await sql(child, 'INSERT INTO effects VALUES (1)');
				});

				try {
					await expect(outer.transaction(async () => undefined)).rejects.toMatchObject({
						code: 'DATABASE_TRANSACTION_SCOPE',
					});
				} finally {
					unblock();
					await first;
				}
			});
			expect(await sql(database, 'SELECT * FROM effects')).toEqual([{ value: 1 }]);
		}));
	for (const format of ['json', 'html'] as const) {
		test(`real HTTP ${format} errors cannot commit a failed business transaction`, async () =>
			fixture(async (database, invoke) => {
				const container = new ServiceContainer();

				container.set(
					CORE_AUTH_TOKEN,
					new AuthManager(
						new GuestGuard({
							production: false,
							allowDevHeaders: false,
							abilities: { admin: [], member: [] },
						}),
					),
				);
				const kernel = createHttpKernel(
					createMockDependencies(container, undefined, undefined, (envelope, work) =>
						invoke((database, policy) => work({ database, policy }), envelope),
					),
				);

				const business = async (
					_request: Request,
					ports: import('#bootstrap/persistenceContracts').BusinessRequestPorts,
				) => {
					return ports.database.transaction(async (child) => {
						await sql(child, 'INSERT INTO effects VALUES (1)');
						throw new Error('observer failed after write');
					});
				};

				const handler =
					format === 'json' ? kernel.route(business) : kernel.route(business, { surface: 'web' });

				const server = Bun.serve({
					port: 0,
					hostname: '127.0.0.1',
					fetch: enterTransport(handler),
				});

				try {
					const response = await fetch(`http://127.0.0.1:${server.port}/failure`, {
						headers: { accept: format === 'json' ? 'application/json' : 'text/html' },
					});

					expect(response.status).toBe(500);
					expect(response.headers.get('content-type')).toContain(
						format === 'json' ? 'application/json' : 'text/html',
					);
					await response.text();
					expect(await sql(database, 'SELECT * FROM effects')).toEqual([]);
				} finally {
					await server.stop(true);
				}
			}));
	}

	test('an intentionally returned 4xx does not imply rollback', async () =>
		fixture(async (database) => {
			const response = await database.transaction(async (child) => {
				await sql(child, 'INSERT INTO effects VALUES (1)');

				return new Response('intentional', { status: 409 });
			});

			expect(response.status).toBe(409);
			expect(await sql(database, 'SELECT * FROM effects')).toEqual([{ value: 1 }]);
		}));
});

test('post-commit SMTP failures retain safe HTTP diagnostics without exposing observer data', async () =>
	fixture(async (db) => {
		const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });

		const port = listener.port;

		listener.stop(true);
		let reads = 0;

		const hostile = Object.defineProperty(new Error('private mail recipient'), 'code', {
			get() {
				reads++;

				return 'PRIVATE';
			},
		});

		const error = await db
			.transaction((tx) => {
				tx.afterCommit(() =>
					defaultSmtpTransport(
						{
							host: '127.0.0.1',
							port,
							from: 'sender@example.test',
							secure: false,
							allowInsecureLocal: true,
						},
						{ to: 'private@example.test', subject: 'private', body: 'private' },
					),
				);
				tx.afterCommit(() => {
					throw hostile;
				});
				tx.afterCommit(() => {
					throw new Proxy(
						{},
						{
							getOwnPropertyDescriptor() {
								throw Error('private proxy');
							},
						},
					);
				});

				return 'private';
			})
			.catch((failure: unknown) => failure);

		for (const errorDetails of [false, true]) {
			const lines: string[] = [];

			const response = runWithLogger(
				new Logger('postcommit', {
					errorDetails,
					sink: {
						write(line) {
							lines.push(line);
						},
					},
				}),
				() => errorResponse(error),
			);

			expect(response.status).toBe(500);
			expect(await response.json()).toEqual({
				error: 'Database work failed after commit.',
				code: 'write_committed',
				details: { data: 'committed', retryable: false },
			});
			expect(lines).toHaveLength(1);
			expect(lines[0]).not.toContain('private');
			expect(lines[0]).toContain('SMTP_CONNECTION_FAILED');
			expect(lines[0]).toContain('ECONNREFUSED');
			expect(lines[0]).toContain('"failedCount":3');
			expect(reads).toBe(0);
		}
	}));

test('only an isolated explicit mail failure is rendered as service unavailable', async () =>
	fixture(async (db) => {
		const delivery = new MailDeliveryUnavailableError(
			Object.assign(new Error('private upstream text'), { code: 'ECONNREFUSED' }),
		);

		const direct = errorResponse(delivery, undefined, false);

		expect(direct.status).toBe(503);
		expect(await direct.json()).toEqual({
			error: 'Mail delivery is unavailable. Try again later.',
			code: 'service_unavailable',
		});
		const failed = async (mixed: boolean) =>
			db
				.transaction((tx) => {
					tx.afterCommit(() => {
						throw delivery;
					});

					if (mixed) {
						tx.afterCommit(() => {
							throw new Error('other private observer failure');
						});
					}

					return 'private data';
				})
				.catch((failure: unknown) => failure);

		const error = await failed(false);

		const lines: string[] = [];

		const logger = new Logger('delivery', {
			errorDetails: false,
			sink: {
				write(line) {
					lines.push(line);
				},
			},
		});

		const response = runWithLogger(logger, () => errorResponse(error));

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			error: 'Mail delivery is unavailable. Try again later.',
			code: 'service_unavailable',
		});
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0] ?? '')).toMatchObject({
			message: 'Mail delivery unavailable',
			codes: ['ECONNREFUSED'],
			status: 503,
		});
		expect(lines[0]).not.toContain('private');
		const html = await webErrorResponse(
			error,
			new Request('https://app.test/email/verification-notification', {
				headers: { accept: 'text/html' },
			}),
			{ enabled: true, production: true, logServerError: false },
		);

		expect(html?.status).toBe(503);
		expect(await html?.text()).toContain('Mail delivery is unavailable.');
		const mixed = errorResponse(await failed(true), undefined, false);

		expect(mixed.status).toBe(500);
		expect(await mixed.json()).toMatchObject({
			details: { data: 'committed', retryable: false },
		});
	}));
