import { describe, expect, test } from 'bun:test';

import { resolveTenant } from '@getstrata/core/tenant/resolveTenant';

import { withBoundDatabase } from '../helpers/boundTableHarness';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';

describe('resolveTenant', () => {
	test('loads an explicit selected database row and returns null for a missing identity', async () => {
		await withIsolatedPostgres(async (isolated) => {
			await withBoundDatabase(
				{
					definition: {
						default: 'main',
						connections: { main: isolatedConnection(isolated) },
					},
				},
				async (database) => {
					await database.execute({
						text: "CREATE TABLE tenant (id INTEGER PRIMARY KEY,slug TEXT,status TEXT NOT NULL DEFAULT 'active')",
						params: [],
					});
					await database.execute({
						text: 'INSERT INTO tenant VALUES ($1,$2)',
						params: [1, 'default'],
					});
					expect(await resolveTenant(database, 1)).toEqual({ id: 1, slug: 'default' });
					expect(await resolveTenant(database, 999)).toBeNull();
				},
			);
		}, 'b4_tenant');
	});
});
