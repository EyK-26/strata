import { describe, expect, test } from 'bun:test';

import { runWithAuthContext } from '#core/auth/authContext';
import { buildRequestCacheKey } from '#core/http/validation';
import { runWithWorkspace } from '#core/workspace/workspaceContext';

describe('buildRequestCacheKey', () => {
	test('includes auth and workspace scopes in cache keys', () => {
		const request = new Request('http://example.test/projects?page=1');

		const guestKey = buildRequestCacheKey('/projects', request);

		expect(guestKey).toBe('guest|w:none|/projects?page=1');

		const guestWorkspaceKey = runWithWorkspace({ id: 4, slug: 'public' }, () =>
			buildRequestCacheKey('/projects', request),
		);

		expect(guestWorkspaceKey).toBe('guest|w:4|/projects?page=1');

		const memberKey = runWithAuthContext(
			{ isActive: true, authVersion: 0, id: 2, role: 'member', abilities: [] },
			null,
			() =>
				runWithWorkspace({ id: 3, slug: 'isolated' }, () =>
					buildRequestCacheKey('/projects', request),
				),
		);

		expect(memberKey).toBe('u:2|w:3|/projects?page=1');
	});
});
