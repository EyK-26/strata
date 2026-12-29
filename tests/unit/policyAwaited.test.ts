import { describe, expect, test } from 'bun:test';

import { runWithAuthContext } from '#core/auth/authContext';
import { Policy, PolicyDeniedError, PolicyGate } from '#core/auth/policy';
import { createAuthorizeMiddleware } from '#core/http/authorizeMiddleware';
import { createApplication } from '#core/runtime/application';

import { deferred } from '../fixtures/applicationOwnershipSupport';
import { bindTestRecord } from '../helpers/boundRecord';
import { withJsonErrorHandling } from '../helpers/jsonErrors';
import { byId } from '../helpers/recordFinders';

const request = () => new Request('http://example.test/records/1');

const guest = { resolve: async () => null };

describe('awaited policy decisions', () => {
	test('retains the private-field receiver across an async decision', async () => {
		class OwnedPolicy extends Policy {
			#owner = 'actor';
			async inspect(user: { id: string }, model: { owner: string }) {
				await Promise.resolve();

				return user.id === this.#owner && model.owner === this.#owner;
			}
		}

		const gate = new PolicyGate({ records: new OwnedPolicy() });

		expect(await gate.allows('records', 'inspect', { id: 'actor' }, { owner: 'actor' })).toBe(true);
		await expect(
			gate.authorize('records', 'inspect', { id: 'other' }, { owner: 'actor' }),
		).rejects.toBeInstanceOf(PolicyDeniedError);
	});

	test('never grants a truthy non-boolean decision', async () => {
		const gate = new PolicyGate();

		for (const result of [1, 'true', {}, [], null, undefined]) {
			gate.register('records', { viewAny: () => result } as never);
			expect(await gate.allows('records', 'viewAny', null)).toBe(false);
			gate.register('records', { viewAny: async () => result } as never);
			await expect(gate.authorize('records', 'viewAny', null)).rejects.toBeInstanceOf(
				PolicyDeniedError,
			);
		}
	});

	test('denies unknown actions, non-functions and Object prototype methods', async () => {
		const gate = new PolicyGate();

		gate.register(
			'records',
			new (class extends Policy {
				override viewAny() {
					return true;
				}
			})(),
		);
		expect(await gate.allows('records', 'viewAny', null)).toBe(true);
		for (const action of [
			null,
			undefined,
			1,
			{},
			{ toString: () => 'viewAny' },
			Symbol('viewAny'),
			'missing',
			'constructor',
			'toString',
			'__defineGetter__',
			'__lookupGetter__',
		]) {
			// Exercise untrusted runtime input which TypeScript rejects for callers.
			expect(await gate.allows('records', action as 'viewAny', null)).toBe(false);
		}

		expect(await gate.allows('missing', 'viewAny', null)).toBe(false);
	});

	test('propagates synchronous and asynchronous operational errors without granting', async () => {
		const failure = new Error('policy lookup failed');

		for (const view of [
			() => {
				throw failure;
			},
			async () => {
				throw failure;
			},
		]) {
			const gate = new PolicyGate();

			gate.register('records', { viewAny: view } as never);
			await expect(gate.allows('records', 'viewAny', null)).rejects.toBe(failure);
			await expect(gate.authorize('records', 'viewAny', null)).rejects.toBe(failure);
		}
	});

	test.each([false, true])(
		'HTTP waits for a pending %s decision before invoking downstream',
		async (allowed) => {
			const decision = deferred<boolean>();

			const entered = deferred();

			class PendingPolicy extends Policy {
				override async viewAny() {
					entered.resolve();

					return decision.promise;
				}
			}

			const gate = new PolicyGate();

			gate.register('records', new PendingPolicy());
			let handled = false;

			const middleware = createAuthorizeMiddleware(gate, 'records', 'viewAny');

			const response = withJsonErrorHandling((request: Request) =>
				middleware(request, async () => {
					handled = true;

					return new Response('ok');
				}),
			)(request());

			await entered.promise;
			expect(handled).toBe(false);
			decision.resolve(allowed);
			expect((await response).status).toBe(allowed ? 200 : 403);
			expect(handled).toBe(allowed);
		},
	);

	test('HTTP maps an async policy exception to an internal error and never invokes downstream', async () => {
		class BrokenPolicy extends Policy {
			override async viewAny(): Promise<boolean> {
				throw new Error('policy database unavailable');
			}
		}

		const gate = new PolicyGate();

		gate.register('records', new BrokenPolicy());
		let handled = false;

		const middleware = createAuthorizeMiddleware(gate, 'records', 'viewAny');

		const response = await withJsonErrorHandling((request: Request) =>
			middleware(request, async () => {
				handled = true;

				return new Response('ok');
			}),
		)(request());

		expect(response.status).toBe(500);
		expect(handled).toBe(false);
	});

	test('secured model binding awaits denial and maps an explicitly visible denial to HTTP 403', async () => {
		class DenyPolicy extends Policy {
			override async view() {
				return false;
			}
		}

		const gate = new PolicyGate();

		gate.register('records', new DenyPolicy());
		let handled = false;

		const handler = bindTestRecord(
			{
				param: 'id',
				find: byId(async (id) => ({ id })),
				authorization: { resource: 'records', action: 'view', conceal: false },
			},
			async () => {
				handled = true;

				return new Response('ok');
			},
			{ auth: guest, authorize: gate.authorizeRecord.bind(gate), etagEnabled: false },
		);

		const input = request() as Request & { params: { id: string } };

		input.params = { id: '1' };
		expect((await withJsonErrorHandling(handler)(input)).status).toBe(403);
		expect(handled).toBe(false);
	});

	test('parallel explicit actors and missing actors never borrow ambient HTTP identity', async () => {
		const seen: unknown[] = [];

		class ActorPolicy extends Policy {
			override async viewAny(user: unknown) {
				await Promise.resolve();
				seen.push(user);

				return user !== undefined && user !== null;
			}
		}

		const gate = new PolicyGate();

		gate.register('records', new ActorPolicy());
		const actors = [{ id: 'first' }, { id: 'second' }];

		await Promise.all(
			actors.map((actor) =>
				runWithAuthContext({ isActive: true, authVersion: 0, id: 1 }, null, async () => {
					expect(await gate.allows('records', 'viewAny', actor)).toBe(true);
					expect(await gate.allows('records', 'viewAny', undefined)).toBe(false);
					expect(await gate.allows('records', 'viewAny', null)).toBe(false);
				}),
			),
		);
		expect(seen.filter(Boolean)).toEqual(actors);
	});

	test('job authorization uses the deliberate actor envelope despite an ambient HTTP user', async () => {
		class JobPolicy extends Policy {
			execute(actor: { kind: string; claims?: { id?: unknown }; policy?: string }) {
				return actor.kind === 'principal' && actor.claims?.id === 'job-actor';
			}
		}

		const gate = new PolicyGate({ jobs: new JobPolicy() });

		const app = createApplication({ providers: [] });

		await app.start();
		try {
			await runWithAuthContext(
				{ isActive: true, authVersion: 0, id: 2, role: 'admin' },
				null,
				async () => {
					await app.run(
						{ kind: 'job', actor: { kind: 'principal', claims: { id: 'job-actor' } } },
						async (scope) => {
							const actor = scope.context.actor;

							if (!actor) {
								throw new Error('Job actor missing');
							}

							await gate.authorize('jobs', 'execute', actor);
						},
					);
					await app.run(
						{ kind: 'job', actor: { kind: 'system', policy: 'cleanup' } },
						async (scope) => {
							const actor = scope.context.actor;

							if (!actor) {
								throw new Error('Job actor missing');
							}

							await expect(gate.authorize('jobs', 'execute', actor)).rejects.toBeInstanceOf(
								PolicyDeniedError,
							);
						},
					);
				},
			);
		} finally {
			await app.stop();
		}
	});
});
