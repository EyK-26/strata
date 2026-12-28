import { describe, expect, test } from 'bun:test';

import { currentWorkspace, currentWorkspaceId } from '#core/workspace/workspaceContext';
import { runWithWorkspaceDatabase } from '#core/workspace/workspaceDatabaseScope';

import { withPolicyPersistence } from '../helpers/policyPersistence';

const workspace = { id: 1, slug: 'acme' };

describe('runWithWorkspaceDatabase', () => {
	test('sets callback workspace context and restores it after nested selected scopes', async () => {
		const statements: Array<{ text: string; params: readonly unknown[] }> = [];

		await withPolicyPersistence(
			{
				async unsafe<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
					statements.push({ text, params });

					return [];
				},
			},
			async ({ database, policy }) => {
				await runWithWorkspaceDatabase(database, policy, workspace, async (child) => {
					expect(currentWorkspace()).toEqual(workspace);
					expect(currentWorkspaceId()).toBe(1);
					await runWithWorkspaceDatabase(child, policy, workspace, async (nested) => {
						expect(nested).not.toBe(child);
						expect(currentWorkspaceId()).toBe(1);
						await nested.execute({ text: 'SELECT nested_work', params: [] });
					});
					expect(currentWorkspace()).toEqual(workspace);
				});
				expect(currentWorkspace()).toBeNull();
			},
			{ envelope: { kind: 'command', workspace: { id: workspace.id } } },
		);
		expect(
			statements.filter(
				(row) =>
					row.text ===
					"SELECT set_config('app.workspace_id', $1, true), set_config('app.account_identifier', '', true)",
			),
		).toHaveLength(2);
		expect(
			statements.filter((row) => row.params.length === 1 && row.params[0] === '1'),
		).toHaveLength(2);
		expect(currentWorkspace()).toBeNull();
	});
	test('refuses an unestablished or different workspace before invoking the callback', async () => {
		let calls = 0;

		await withPolicyPersistence(
			{
				async unsafe() {
					calls++;

					return [];
				},
			},
			async ({ database, policy }) => {
				await expect(
					runWithWorkspaceDatabase(database, policy, { id: 2, slug: 'other' }, async () => {
						calls++;
					}),
				).rejects.toThrow('Established workspace identity mismatch');
			},
			{ envelope: { kind: 'command', workspace: { id: workspace.id } } },
		);
		expect(calls).toBe(0);
	});

	test('a missing workspace or policy rejects the returned promise instead of throwing', async () => {
		await withPolicyPersistence(
			{ unsafe: async <T>(): Promise<T[]> => [] },
			async ({ database, policy }) => {
				const missingWorkspace = runWithWorkspaceDatabase(
					database,
					policy,
					undefined as never,
					() => 1,
				);

				const missingPolicy = runWithWorkspaceDatabase(
					database,
					undefined as never,
					workspace,
					() => 1,
				);

				await expect(missingWorkspace).rejects.toThrow(TypeError);
				await expect(missingPolicy).rejects.toThrow(TypeError);
			},
		);
	});
});
