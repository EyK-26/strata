import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { createScimAuthenticator } from '#core/auth/scimAuthMiddleware';
import { createDatabaseBindings } from '#core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';
import { AuthEvents } from '#core/security/securityEvents';
import { currentWorkspaceId, runWithWorkspace } from '#core/workspace/workspaceContext';

import {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
} from '../helpers/isolatedPostgres';

let app: ReturnType<typeof createApplication>;

beforeEach(async () => {
	const database = await createIsolatedPostgres('b4_scim');

	app = createApplication({
		providers: [isolatedPostgresProvider(database)],
		services: createDatabaseBindings({
			main: isolatedConnection(database),
		}),
	});
	await startIsolatedPostgresApplication(app, [database]);
	await app.run(async (scope) => {
		const session = scope.resolve(DATABASE_SESSION_TOKEN);

		await session.execute({
			text: 'CREATE TABLE workspaces (id INTEGER PRIMARY KEY, slug TEXT)',
			params: [],
		});
		await session.execute({ text: "INSERT INTO workspaces VALUES (1, 'acme')", params: [] });
	});
});
afterEach(async () => {
	expect((await app.stop()).successful).toBe(true);
});

const middleware = createScimAuthenticator({
	resolveToken: (token) =>
		token === 'valid-token' ? 1 : token === 'missing-workspace-token' ? 999 : null,
	resolveWorkspace: async (database, id) => {
		const rows = await database.execute<{ id: number; slug: string }>({
			text: 'SELECT id, slug FROM workspaces WHERE id = $1',
			params: [id],
		});

		return rows[0] ?? null;
	},
});

function authenticate(request: Request) {
	return app.run((scope) => middleware(request, scope.resolve(DATABASE_SESSION_TOKEN)));
}

describe('createScimAuthenticator explicit authenticator', () => {
	test('rejects requests without bearer tokens', async () => {
		const response = await authenticate(new Request('http://example.test/scim/Users'));

		expect(response).toBeInstanceOf(Response);

		if (!(response instanceof Response)) {
			throw new Error('Expected bearer rejection');
		}

		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({ detail: 'SCIM bearer token required.' });
	});
	test('rejects invalid bearer tokens', async () => {
		const response = await authenticate(
			new Request('http://example.test/scim/Users', {
				headers: { authorization: 'Bearer invalid-token' },
			}),
		);

		if (!(response instanceof Response)) {
			throw new Error('Expected invalid-token rejection');
		}

		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({ detail: 'Invalid SCIM bearer token.' });
	});
	test('rejects tokens mapped to missing workspaces', async () => {
		const response = await authenticate(
			new Request('http://example.test/scim/Users', {
				headers: { authorization: 'Bearer missing-workspace-token' },
			}),
		);

		if (!(response instanceof Response)) {
			throw new Error('Expected missing-workspace rejection');
		}

		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({ detail: 'SCIM workspace not found.' });
	});
	test('returns the validated workspace before a consumer runs its next handler', async () => {
		const workspace = await authenticate(
			new Request('http://example.test/scim/Users', {
				headers: { authorization: 'Bearer valid-token' },
			}),
		);

		if (workspace instanceof Response) {
			throw new Error('Expected authenticated workspace');
		}

		expect(workspace).toEqual({ id: 1, slug: 'acme' });
		let nextCalled = false;

		const response = await runWithWorkspace(workspace, async () => {
			nextCalled = true;

			return Response.json({ ok: true });
		});

		expect(nextCalled).toBe(true);
		expect(response.status).toBe(200);
	});
	test('consumer contract establishes ALS only from the authenticated workspace result', async () => {
		const workspace = await authenticate(
			new Request('http://example.test/scim/v2/Users', {
				headers: { authorization: 'Bearer valid-token' },
			}),
		);

		if (workspace instanceof Response) {
			throw new Error('Expected authenticated workspace');
		}

		const seen = await runWithWorkspace(workspace, () => currentWorkspaceId());

		expect(seen).toBe(1);
		expect(() => currentWorkspaceId()).toThrow('Workspace context is required.');
	});
});

test('SCIM workspace resolver mismatch rejects before consumer admission and preserves the surrounding workspace', async () => {
	const lookedUp: number[] = [];

	let queries = 0;

	let consumers = 0;

	const authenticate = createScimAuthenticator({
		resolveToken: (token) => (token === 'fixture-token' ? 1 : null),
		resolveWorkspace: async (database, id) => {
			lookedUp.push(id);
			queries++;
			const [workspace] = await database.execute<{ id: number; slug: string }>({
				text: 'SELECT id,slug FROM workspaces WHERE id=$1',
				params: [id],
			});

			if (!workspace) {
				throw new Error('Missing fixture workspace');
			}

			return { ...workspace, id: workspace.id + 1 };
		},
	});

	await runWithWorkspace({ id: 77, slug: 'surrounding' }, async () => {
		await expect(
			app.run(async (scope) => {
				const workspace = await authenticate(
					new Request('http://example.test/scim/Users', {
						headers: { authorization: 'Bearer fixture-token' },
					}),
					scope.resolve(DATABASE_SESSION_TOKEN),
				);

				if (workspace instanceof Response) {
					throw new Error('Unexpected fixture authentication rejection');
				}

				return runWithWorkspace(workspace, () => {
					consumers++;

					return new Response('unexpected');
				});
			}),
		).rejects.toThrow('different identity');
		expect(currentWorkspaceId()).toBe(77);
	});
	expect(lookedUp).toEqual([1]);
	expect(queries).toBe(1);
	expect(consumers).toBe(0);
	expect(() => currentWorkspaceId()).toThrow('Workspace context is required');
});

test('every refused SCIM credential records a provisioning security event, and an accepted one none', async () => {
	const warnings: unknown[] = [];

	const authenticate = createScimAuthenticator({
		authEvents: new AuthEvents({
			info: () => {
				throw new Error('No success event is expected.');
			},
			warn: (_message, context) => warnings.push(context),
		}),
		resolveToken: (token) =>
			token === 'valid-token' ? 1 : token === 'missing-workspace-token' ? 999 : null,
		resolveWorkspace: async (database, id) =>
			(
				await database.execute<{ id: number; slug: string }>({
					text: 'SELECT id, slug FROM workspaces WHERE id = $1',
					params: [id],
				})
			)[0] ?? null,
	});

	for (const authorization of [undefined, 'Bearer guessed', 'Bearer missing-workspace-token']) {
		const result = await app.run((scope) =>
			authenticate(
				new Request('http://example.test/scim/v2/Users', {
					headers: authorization ? { authorization } : {},
				}),
				scope.resolve(DATABASE_SESSION_TOKEN),
			),
		);

		expect(result instanceof Response && result.status).toBe(401);
	}

	expect(
		await app.run((scope) =>
			authenticate(
				new Request('http://example.test/scim/v2/Users', {
					headers: { authorization: 'Bearer valid-token' },
				}),
				scope.resolve(DATABASE_SESSION_TOKEN),
			),
		),
	).toEqual({ id: 1, slug: 'acme' });
	expect(warnings).toEqual(
		Array.from({ length: 3 }, () => ({
			event: 'auth.provisioning',
			outcome: 'denied',
			mechanism: 'scim',
		})),
	);
});
