import { describe, expect, test } from 'bun:test';

import { resolveWorkspace } from '#core/workspace/resolveWorkspace';

import { withBoundDatabase } from '../helpers/boundTableHarness';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';

describe('resolveWorkspace', () => {
	test('loads an explicit selected database row and returns null for a missing identity', async () => {
		await withIsolatedPostgres(async (isolated) => {
			await withBoundDatabase(
				{
					definition: {
						main: isolatedConnection(isolated),
					},
				},
				async (database) => {
					await database.execute({
						text: "CREATE TABLE workspaces (id INTEGER PRIMARY KEY,slug TEXT,status TEXT NOT NULL DEFAULT 'active')",
						params: [],
					});
					await database.execute({
						text: 'INSERT INTO workspaces VALUES ($1,$2)',
						params: [1, 'default'],
					});
					expect(await resolveWorkspace(database, 1)).toEqual({ id: 1, slug: 'default' });
					expect(await resolveWorkspace(database, 999)).toBeNull();
				},
			);
		}, 'b4_workspace');
	});
});
