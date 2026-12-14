import { describe, expect, test } from 'bun:test';

import { resolveAbilitiesForRole } from '../../src/domain/abilities';

describe('abilities', () => {
	test('members receive scoped abilities', () => {
		const abilities = resolveAbilitiesForRole('member');

		expect(abilities).toContain('profile:read');
		expect(abilities).toContain('auth:tokens:write');
		expect(abilities).not.toContain('*');
	});

	test('admins receive only explicit grants', () => {
		expect(resolveAbilitiesForRole('admin')).toContain('audit:export');
		expect(resolveAbilitiesForRole('admin')).not.toContain('*');
	});
});
