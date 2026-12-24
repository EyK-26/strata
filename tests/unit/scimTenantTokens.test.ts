import { afterEach, describe, expect, test } from 'bun:test';

import {
	createScimTokenResolver,
	parseScimTenantTokens,
	resolveScimTenantFromToken,
} from '@getstrata/core/security/scimTenantTokens';

import { TEST_SCIM_BEARER_TOKEN } from '../../src/domain/scim';

const originalTenantTokens = process.env.SCIM_TENANT_TOKENS;

const originalBearerToken = process.env.SCIM_BEARER_TOKEN;

afterEach(() => {
	if (originalTenantTokens === undefined) {
		delete process.env.SCIM_TENANT_TOKENS;
	} else {
		process.env.SCIM_TENANT_TOKENS = originalTenantTokens;
	}

	if (originalBearerToken === undefined) {
		delete process.env.SCIM_BEARER_TOKEN;
	} else {
		process.env.SCIM_BEARER_TOKEN = originalBearerToken;
	}
});

describe('scimTenantTokens', () => {
	test('parses tenant token map', () => {
		const tokens = parseScimTenantTokens('1:token-a,2:token-b');

		expect(tokens.get(1)).toBe('token-a');
		expect(tokens.get(2)).toBe('token-b');
	});

	test('resolves tenant from SCIM_TENANT_TOKENS', () => {
		process.env.SCIM_TENANT_TOKENS = '2:tenant-two-token,3:tenant-three-token';
		expect(resolveScimTenantFromToken('tenant-two-token', process.env)).toBe(2);
		expect(resolveScimTenantFromToken('tenant-three-token', process.env)).toBe(3);
	});

	test('falls back to default tenant for global SCIM token', () => {
		delete process.env.SCIM_TENANT_TOKENS;
		process.env.SCIM_BEARER_TOKEN = TEST_SCIM_BEARER_TOKEN;
		expect(resolveScimTenantFromToken(TEST_SCIM_BEARER_TOKEN, process.env)).toBe(1);
	});

	test('rejects empty presented tokens and empty fallback secrets', () => {
		delete process.env.SCIM_TENANT_TOKENS;
		delete process.env.SCIM_BEARER_TOKEN;
		expect(resolveScimTenantFromToken('', process.env)).toBeNull();
		expect(resolveScimTenantFromToken('   ', process.env)).toBeNull();
		process.env.SCIM_BEARER_TOKEN = '';
		expect(resolveScimTenantFromToken('non-empty-presented', process.env)).toBeNull();
		process.env.SCIM_BEARER_TOKEN = '   ';
		expect(resolveScimTenantFromToken('non-empty-presented', process.env)).toBeNull();
	});

	test('rejects malformed tenant token entries and refuses unknown tokens', () => {
		delete process.env.SCIM_TENANT_TOKENS;
		delete process.env.SCIM_BEARER_TOKEN;
		expect(() => parseScimTenantTokens('bad-entry,2:valid-token')).toThrow('SCIM tenant token');
		expect(parseScimTenantTokens('')).toEqual(new Map());
		expect(parseScimTenantTokens('   ')).toEqual(new Map());
		expect(() => parseScimTenantTokens('0:zero,abc:token,-2:neg')).toThrow('SCIM tenant token');
		expect(resolveScimTenantFromToken('unknown-token', process.env)).toBeNull();
		process.env.SCIM_BEARER_TOKEN = 'global-scim-token';
		expect(resolveScimTenantFromToken('unknown-token', process.env)).toBeNull();
	});
});

test('SCIM token configuration preserves colon-containing credentials and needs no global token', () => {
	const environment = { SCIM_TENANT_TOKENS: '2:issuer:tenant:secret' };

	const resolve = createScimTokenResolver(environment);

	environment.SCIM_TENANT_TOKENS = '3:changed';
	expect(resolve('issuer:tenant:secret')).toBe(2);
	expect(resolve('issuer')).toBeNull();
	expect(resolve('changed')).toBeNull();
	expect(createScimTokenResolver({})('anything')).toBeNull();
});

test('SCIM rejects lossy IDs, empty entries, duplicate tenants and ambiguous credentials', () => {
	for (const raw of [
		'1junk:secret',
		'1.5:secret',
		'1e2:secret',
		'+1:secret',
		'01:secret',
		'9007199254740992:secret',
		'1:',
		':secret',
		'1:secret,',
		'1:one,,2:two',
		'1:one,1:two',
		'1:shared,2:shared',
		'1:inner whitespace',
	]) {
		try {
			parseScimTenantTokens(raw);
			throw new Error('Expected invalid configuration');
		} catch (error) {
			expect(error).toBeInstanceOf(TypeError);
			expect(String(error)).not.toContain('secret');
		}
	}

	expect(() =>
		createScimTokenResolver({
			SCIM_TENANT_TOKENS: '2:shared',
			SCIM_BEARER_TOKEN: 'shared',
		}),
	).toThrow('ambiguous');
});

test('workspace 1 takes its token from one setting only', () => {
	const env = { SCIM_BEARER_TOKEN: 'for-one', SCIM_TENANT_TOKENS: '1:also-for-one,2:for-two' };

	expect(() => createScimTokenResolver(env)).toThrow('Workspace 1 has a token in both');

	const resolve = createScimTokenResolver({ ...env, SCIM_TENANT_TOKENS: '2:for-two' });

	expect([resolve('for-one'), resolve('for-two')]).toEqual([1, 2]);
});
