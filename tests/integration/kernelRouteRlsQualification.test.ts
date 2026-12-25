import { expect, test } from 'bun:test';

import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import { currentAuthUser } from '@getstrata/core/auth/authContext';
import { authenticatedAuth } from '@getstrata/core/auth/authOutcome';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { createApplication } from '@getstrata/core/runtime/application';
import { currentTenant } from '@getstrata/core/tenant/tenantContext';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createMockDependencies } from '../unit/testHelpers';

test('an RLS route establishes metadata and one PostgreSQL tenant transaction', async () => {
	await withIsolatedPostgres(async (database) => {
		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				connections: { main: isolatedConnection(database) },
			}),
		});

		const invocations: Array<[unknown, number | undefined]> = [];

		const appliedTenants: Array<string | undefined> = [];

		const invoke = createPersistenceInvocation(app, 'main');

		const kernel = createHttpKernel(
			createMockDependencies(
				new ServiceContainer(),
				undefined,
				undefined,
				(envelope, work, options) => {
					invocations.push([envelope.metadata?.phase, envelope.tenant?.id]);

					return invoke(
						envelope,
						(ports) =>
							work({
								database: ports.database,
								policy: {
									run(selected, policy, execute) {
										return ports.policy.run(selected, policy, async (transaction) => {
											const [row] = await transaction.execute<{ tenant: string }>({
												text: "SELECT current_setting('app.tenant_id', true) AS tenant",
												params: [],
											});

											appliedTenants.push(row?.tenant);

											return execute(transaction);
										});
									},
								},
							}),
						options,
					);
				},
				{
					tenancy: 'rls',
					production: false,
					allowTenantDevHeaders: true,
					metadata: Object.assign(
						() => ({
							authenticate: async () =>
								authenticatedAuth({ id: 21, isActive: true, authVersion: 0 }, 'basic'),
							memberships: async () => [{ organization_id: 6, role: 'member' as const }],
							workspaceAbilities: () => [],
							tenant: async (id: number) => ({ id, slug: 'fixture' }),
						}),
						{ standardCredentials: true as const },
					),
				},
			),
		);

		const work = () => Response.json({ user: currentAuthUser()?.id, tenant: currentTenant()?.id });

		try {
			await app.start();
			const route = kernel.route(work);

			const response = await route(
				new Request('https://app.example.test/api/orders', {
					headers: { authorization: 'Bearer fixture', 'x-tenant-id': '6' },
				}),
			);

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ user: 21, tenant: 6 });
			expect(invocations).toEqual([
				['metadata', undefined],
				['business', 6],
			]);
			expect(appliedTenants).toEqual(['6']);
		} finally {
			kernel.dispose();
			await app.stop();
		}
	}, 'kernel_route');
});
