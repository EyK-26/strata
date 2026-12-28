import { describe, expect, test } from 'bun:test';

import {
	currentWorkspace,
	currentWorkspaceId,
	runWithWorkspace,
} from '#core/workspace/workspaceContext';

describe('workspaceContext', () => {
	test('refuses to invent a workspace id outside workspace scope', () => {
		expect(currentWorkspace()).toBeNull();
		expect(() => currentWorkspaceId()).toThrow('Workspace context is required.');
	});

	test('runs callbacks within workspace scope', () => {
		const workspace = { id: 9, slug: 'acme', plan: 'pro' as const, region: 'us' as const };

		runWithWorkspace(workspace, () => {
			expect(currentWorkspace()).toEqual(workspace);
			expect(currentWorkspaceId()).toBe(9);
		});

		expect(currentWorkspace()).toBeNull();
	});

	test('preserves arbitrary application metadata without interpreting it', () => {
		const workspace = { id: 9, slug: 'acme', metadata: { entitlement: 'campus', region: 'moon' } };

		runWithWorkspace(workspace, () =>
			expect(currentWorkspace()?.metadata).toEqual(workspace.metadata),
		);
	});
});
