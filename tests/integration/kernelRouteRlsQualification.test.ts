import { expect, test } from 'bun:test';

import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { currentAuthUser } from '#core/auth/authContext';
import { authenticatedAuth } from '#core/auth/authOutcome';
import { createDatabaseBindings } from '#core/database/bindings';
import { createApplication } from '#core/runtime/application';
import { currentWorkspace } from '#core/workspace/workspaceContext';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { enterTransport } from '../helpers/enterTransport';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createMockDependencies } from '../unit/testHelpers';

test('an RLS route establishes metadata and one PostgreSQL workspace transaction', async () => {
	await withIsolatedPostgres(async (database) => {
		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				main: isolatedConnection(database),
			}),
		});

		const invocations: Array<[unknown, number | undefined]> = [];

		const appliedWorkspaces: Array<string | undefined> = [];

		const invoke = createPersistenceInvocation(app);

		const kernel = createHttpKernel(
			createMockDependencies(
				new ServiceContainer(),
				undefined,
				undefined,
				(envelope, work, options) => {
					invocations.push([envelope.metadata?.phase, envelope.workspace?.id]);

					return invoke(
						envelope,
						(ports) =>
							work({
								database: ports.database,
								policy: {
									run(selected, policy, execute) {
										return ports.policy.run(selected, policy, async (transaction) => {
											const [row] = await transaction.execute<{ workspace: string }>({
												text: "SELECT current_setting('app.workspace_id', true) AS workspace",
												params: [],
											});

											appliedWorkspaces.push(row?.workspace);

											return execute(transaction);
										});
									},
								},
							}),
						options,
					);
				},
				{
					workspaces: true,
					production: false,
					allowWorkspaceDevHeaders: true,
					metadata: Object.assign(
						() => ({
							authenticate: async () =>
								authenticatedAuth({ id: 21, isActive: true, authVersion: 0 }, 'basic'),
							memberships: async () => [{ workspace_id: 6, role: 'member' as const }],
							workspaceAbilities: () => [],
							workspace: async (id: number) => ({ id, slug: 'fixture' }),
						}),
						{ standardCredentials: true as const },
					),
				},
			),
		);

		const work = () =>
			Response.json({ user: currentAuthUser()?.id, workspace: currentWorkspace()?.id });

		try {
			await app.start();
			const route = enterTransport(kernel.route(work));

			const response = await route(
				new Request('https://app.example.test/api/orders', {
					headers: { authorization: 'Bearer fixture', 'x-workspace-id': '6' },
				}),
			);

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ user: 21, workspace: 6 });
			expect(invocations).toEqual([
				['metadata', undefined],
				['business', 6],
			]);
			expect(appliedWorkspaces).toEqual(['6']);
		} finally {
			await app.stop();
		}
	}, 'kernel_route');
});
