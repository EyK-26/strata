import { afterEach, describe, expect, test } from 'bun:test';

import {
	createScimTokenResolver,
	parseScimWorkspaceTokens,
} from '#core/security/scimWorkspaceTokens';

const TEST_SCIM_BEARER_TOKEN = 'strata-scim-test-token';

const originalWorkspaceTokens = process.env.SCIM_WORKSPACE_TOKENS;

const originalBearerToken = process.env.SCIM_BEARER_TOKEN;

afterEach(() => {
	if (originalWorkspaceTokens === undefined) {
		delete process.env.SCIM_WORKSPACE_TOKENS;
	} else {
		process.env.SCIM_WORKSPACE_TOKENS = originalWorkspaceTokens;
	}

	if (originalBearerToken === undefined) {
		delete process.env.SCIM_BEARER_TOKEN;
	} else {
		process.env.SCIM_BEARER_TOKEN = originalBearerToken;
	}
});

describe('scimWorkspaceTokens', () => {
	test('parses workspace token map', () => {
		const tokens = parseScimWorkspaceTokens('1:token-a,2:token-b');

		expect(tokens.get(1)).toBe('token-a');
		expect(tokens.get(2)).toBe('token-b');
	});

	test('resolves workspace from SCIM_WORKSPACE_TOKENS', () => {
		process.env.SCIM_WORKSPACE_TOKENS = '2:workspace-two-token,3:workspace-three-token';
		expect(createScimTokenResolver(process.env)('workspace-two-token')).toBe(2);
		expect(createScimTokenResolver(process.env)('workspace-three-token')).toBe(3);
	});

	test('falls back to default workspace for global SCIM token', () => {
		delete process.env.SCIM_WORKSPACE_TOKENS;
		process.env.SCIM_BEARER_TOKEN = TEST_SCIM_BEARER_TOKEN;
		expect(createScimTokenResolver(process.env)(TEST_SCIM_BEARER_TOKEN)).toBe(1);
	});

	test('rejects empty presented tokens and empty fallback secrets', () => {
		delete process.env.SCIM_WORKSPACE_TOKENS;
		delete process.env.SCIM_BEARER_TOKEN;
		expect(createScimTokenResolver(process.env)('')).toBeNull();
		expect(createScimTokenResolver(process.env)('   ')).toBeNull();
		process.env.SCIM_BEARER_TOKEN = '';
		expect(createScimTokenResolver(process.env)('non-empty-presented')).toBeNull();
		process.env.SCIM_BEARER_TOKEN = '   ';
		expect(createScimTokenResolver(process.env)('non-empty-presented')).toBeNull();
	});

	test('rejects malformed workspace token entries and refuses unknown tokens', () => {
		delete process.env.SCIM_WORKSPACE_TOKENS;
		delete process.env.SCIM_BEARER_TOKEN;
		expect(() => parseScimWorkspaceTokens('bad-entry,2:valid-token')).toThrow(
			'SCIM workspace token',
		);
		expect(parseScimWorkspaceTokens('')).toEqual(new Map());
		expect(parseScimWorkspaceTokens('   ')).toEqual(new Map());
		expect(() => parseScimWorkspaceTokens('0:zero,abc:token,-2:neg')).toThrow(
			'SCIM workspace token',
		);
		expect(createScimTokenResolver(process.env)('unknown-token')).toBeNull();
		process.env.SCIM_BEARER_TOKEN = 'global-scim-token';
		expect(createScimTokenResolver(process.env)('unknown-token')).toBeNull();
	});
});

test('SCIM token configuration preserves colon-containing credentials and needs no global token', () => {
	const environment = { SCIM_WORKSPACE_TOKENS: '2:issuer:workspace:secret' };

	const resolve = createScimTokenResolver(environment);

	environment.SCIM_WORKSPACE_TOKENS = '3:changed';
	expect(resolve('issuer:workspace:secret')).toBe(2);
	expect(resolve('issuer')).toBeNull();
	expect(resolve('changed')).toBeNull();
	expect(createScimTokenResolver({})('anything')).toBeNull();
});

test('SCIM rejects lossy IDs, empty entries, duplicate workspaces and ambiguous credentials', () => {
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
			parseScimWorkspaceTokens(raw);
			throw new Error('Expected invalid configuration');
		} catch (error) {
			expect(error).toBeInstanceOf(TypeError);
			expect(String(error)).not.toContain('secret');
		}
	}

	expect(() =>
		createScimTokenResolver({
			SCIM_WORKSPACE_TOKENS: '2:shared',
			SCIM_BEARER_TOKEN: 'shared',
		}),
	).toThrow('ambiguous');
});

test('workspace 1 takes its token from one setting only', () => {
	const env = { SCIM_BEARER_TOKEN: 'for-one', SCIM_WORKSPACE_TOKENS: '1:also-for-one,2:for-two' };

	expect(() => createScimTokenResolver(env)).toThrow('Workspace 1 has a token in both');

	const resolve = createScimTokenResolver({ ...env, SCIM_WORKSPACE_TOKENS: '2:for-two' });

	expect([resolve('for-one'), resolve('for-two')]).toEqual([1, 2]);
});
