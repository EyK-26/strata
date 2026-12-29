/** What each guard of a route answers a caller it refuses, on an API route and on a page. */
import { afterAll, beforeAll, expect, test } from 'bun:test';

import {
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
} from '#bootstrap/config';
import type { HttpRouteOptions } from '#bootstrap/httpKernel';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import type { AbilityChecker } from '#core/auth/abilityChecker';
import type { AuthUser, CredentialSource } from '#core/auth/authContext';
import { absentAuth, authenticatedAuth } from '#core/auth/authOutcome';
import { Policy, PolicyGate } from '#core/auth/policy';
import { createTokenAbilityChecker } from '#core/auth/tokenAbilityChecker';
import { createDatabaseBindings } from '#core/database/bindings';
import { ForbiddenError } from '#core/errors/http';
import { createApplication } from '#core/runtime/application';

import { createHttpKernel, type HttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { enterTransport } from '../helpers/enterTransport';
import {
	createIsolatedPostgres,
	isolatedConnection,
	type IsolatedPostgres,
} from '../helpers/isolatedPostgres';
import { sharedThrottles } from '../helpers/sharedThrottles';
import { createMockDependencies } from '../unit/testHelpers';

class ReportPolicy extends Policy<AuthUser | null> {
	override viewAny(user?: AuthUser | null): boolean {
		return user?.abilities?.includes('reports:read') === true;
	}
}

const checker = createTokenAbilityChecker();

/** Gives its refusal details, which are for the application and not for the caller. */
const abilities: AbilityChecker = {
	...checker,
	requireAbility(user, ability) {
		if (!checker.tokenCan(user, ability)) {
			try {
				checker.requireAbility(user, ability);
			} catch (error) {
				const { message, code } = error as ForbiddenError;

				throw new ForbiddenError(message, code, { asked: ability });
			}
		}
	},
};

const verified = '2026-01-01T00:00:00.000Z';

const account = (id: number, rest: Partial<AuthUser> = {}): AuthUser => ({
	id,
	isActive: true,
	authVersion: 0,
	emailVerifiedAt: verified,
	...rest,
});

type Role = 'owner' | 'member';

/** Who calls: the account, the credential, and the memberships it has. */
const callers: Record<string, [AuthUser | null, CredentialSource, [workspace: number, Role][]]> = {
	guest: [null, null, []],
	member: [account(1), 'session', [[1, 'member']]],
	'unverified member': [account(2, { emailVerifiedAt: null }), 'session', [[1, 'member']]],
	owner: [account(7, { mfaEnabled: true }), 'session', [[1, 'owner']]],
	'owner without a second factor': [account(3), 'session', [[1, 'owner']]],
	'owner of another workspace': [account(4, { mfaEnabled: true }), 'session', [[2, 'owner']]],
	'token of a member': [
		account(5, { tokenId: 50, tokenScoped: true, abilities: ['notes:read'] }),
		'bearer',
		[[1, 'member']],
	],
	'token with the ability': [
		account(8, { tokenId: 80, tokenScoped: true, mfaEnabled: true, abilities: ['reports:read'] }),
		'bearer',
		[[1, 'owner']],
	],
	'token of another workspace': [
		account(6, { tokenId: 60, tokenScoped: true, abilities: ['reports:read'] }),
		'bearer',
		[[2, 'owner']],
	],
};

let database: IsolatedPostgres;

let application: ReturnType<typeof createApplication>;

let kernel: HttpKernel;

beforeAll(async () => {
	database = await createIsolatedPostgres('guard_refusals');
	application = createApplication({
		providers: [],
		services: createDatabaseBindings({ main: isolatedConnection(database) }),
	});
	await application.start();

	const container = new ServiceContainer();

	const gate = new PolicyGate();

	gate.register('reports', new ReportPolicy());
	container.set(CORE_POLICY_GATE_TOKEN, gate);
	container.set(CORE_POLICY_REGISTRY_TOKEN, gate);
	container.set(CORE_ABILITY_CHECKER_TOKEN, abilities);
	container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, sharedThrottles());
	kernel = createHttpKernel(
		createMockDependencies(
			container,
			undefined,
			undefined,
			createPersistenceInvocation(application),
			{
				workspaces: true,
				responsePolicy: { rateLimitPerMinute: 10_000 },
				features: { viewsEnabled: true, emailVerificationRequired: true, etagEnabled: true },
				metadata: () => {
					const caller = (request: Request) =>
						callers[request.headers.get('x-caller') ?? 'guest'] ?? [null, null, []];

					let memberships: [number, Role][] = [];

					return {
						async authenticate(request) {
							const [user, source, held] = caller(request);

							memberships = held;

							return user ? authenticatedAuth(user, source) : absentAuth;
						},
						memberships: async () =>
							memberships.map(([workspace_id, role]) => ({ workspace_id, role })),
						workspaceAbilities: (role) =>
							role === 'owner' ? ['reports:read', 'notes:read'] : ['notes:read'],
						workspace: async (id) => ({ id, slug: `workspace-${id}` }),
					};
				},
			},
		),
	);
});

afterAll(async () => {
	await application?.stop();
	await database?.drop();
});

/** Who is refused: with this status, message and code as JSON, and with this page. */
type Refusal = [
	guard: string,
	options: HttpRouteOptions,
	caller: string,
	json: [status: number, error: string, code: string],
	/** Where a browser is sent; without it the page has the status and the message. */
	page?: { readonly to: string; readonly remembers?: boolean },
];

const NOT_A_MEMBER =
	'Your account is not a member of this workspace yet. Ask a workspace administrator to invite you.';

const OTHER_WORKSPACE =
	'This API token does not give access to this workspace. Create one while signed in to this workspace, with the abilities it needs.';

const NO_TOKENS = 'This route does not accept API tokens.';

const signIn = { to: '/login?redirect=%2Freports%3Fpage%3D2', remembers: true };

const confirm = { to: '/confirm-password?redirect=%2Freports%3Fpage%3D2' };

const verify = { to: '/email/verify', remembers: true };

const ability = { ability: 'reports:read' };

const tokenAbility = { tokenAbility: 'reports:read' };

const policy = { policy: { resource: 'reports', action: 'viewAny' } };

const refusals: Refusal[] = [
	['signed in', { auth: 'required' }, 'guest', [401, 'Unauthorized', 'unauthorized'], signIn],
	['an account', { auth: 'account' }, 'guest', [401, 'Unauthorized', 'unauthorized'], signIn],
	[
		'a member',
		{ auth: 'required' },
		'owner of another workspace',
		[403, NOT_A_MEMBER, 'forbidden'],
	],
	[
		'no token',
		{ auth: 'required' },
		'token of a member',
		[403, NO_TOKENS, 'credential_not_supported'],
	],
	['no token', policy, 'token of a member', [403, NO_TOKENS, 'credential_not_supported']],
	['verified', { auth: 'verified' }, 'guest', [401, 'Unauthorized', 'unauthorized'], signIn],
	[
		'verified',
		{ auth: 'verified' },
		'unverified member',
		[403, 'Your email address is not verified.', 'email_unverified'],
		verify,
	],
	[
		'verified',
		{ auth: 'verified' },
		'owner of another workspace',
		[403, NOT_A_MEMBER, 'forbidden'],
	],
	[
		'password confirmed',
		{ passwordConfirm: true },
		'guest',
		[401, 'Authentication required.', 'unauthorized'],
		signIn,
	],
	[
		'password confirmed',
		{ passwordConfirm: true },
		'member',
		[423, 'Password confirmation required.', 'password_confirmation_required'],
		confirm,
	],
	['ability', ability, 'guest', [401, 'Unauthorized', 'unauthorized'], signIn],
	['ability', ability, 'member', [403, 'Missing ability: reports:read', 'token_ability_missing']],
	[
		'ability',
		ability,
		'owner without a second factor',
		[
			403,
			'Your role in this workspace has the ability reports:read, which needs multi-factor authentication.',
			'ability_withheld',
		],
	],
	['ability', ability, 'owner of another workspace', [403, NOT_A_MEMBER, 'forbidden']],
	['ability', ability, 'token of another workspace', [403, OTHER_WORKSPACE, 'forbidden']],
	['token ability', tokenAbility, 'guest', [401, 'Unauthorized', 'unauthorized'], signIn],
	[
		'token ability',
		tokenAbility,
		'token of a member',
		[403, 'Missing ability: reports:read', 'token_ability_missing'],
	],
	[
		'token ability',
		tokenAbility,
		'token of another workspace',
		[403, OTHER_WORKSPACE, 'forbidden'],
	],
	['policy', policy, 'guest', [403, 'Forbidden', 'forbidden']],
	['policy', policy, 'member', [403, 'Forbidden', 'forbidden']],
	['policy', policy, 'owner of another workspace', [403, 'Forbidden', 'forbidden']],
	[
		'policy',
		policy,
		'owner without a second factor',
		[
			403,
			'Using the rights of your role in this workspace may need multi-factor authentication.',
			'ability_withheld',
		],
	],
	['administrator', { admin: true }, 'guest', [401, 'Unauthorized', 'unauthorized'], signIn],
	[
		'administrator',
		{ admin: true },
		'member',
		[403, 'Platform admin access required.', 'forbidden'],
	],
	[
		'administrator',
		{ admin: true },
		'owner of another workspace',
		[403, NOT_A_MEMBER, 'forbidden'],
	],
];

async function ask(options: HttpRouteOptions, caller: string, accept: string) {
	let handled = false;

	const route = enterTransport(
		kernel.route(async () => {
			handled = true;

			return new Response('served');
		}, options),
		{ template: '/reports' },
	);

	const response = await route(
		new Request('https://app.example.test/reports?page=2', {
			headers: { accept, 'x-caller': caller },
		}),
	);

	return { response, text: await response.text(), handled };
}

for (const [guard, options, caller, [status, error, code], page] of refusals) {
	test(`${guard} (${JSON.stringify(options)}) refuses: ${caller}`, async () => {
		// An API route answers JSON whatever the client accepts, a page when it is asked for JSON.
		for (const [surface, accept] of [
			['api', 'application/json'],
			['api', 'text/html'],
			['web', 'application/json'],
		] as const) {
			const { response, text, handled } = await ask({ ...options, surface }, caller, accept);

			expect([surface, accept, handled, response.status]).toEqual([surface, accept, false, status]);
			expect(JSON.parse(text)).toEqual({ error, code });
			expect(response.headers.get('cache-control')).toBe('no-store');
			expect(response.headers.has('location')).toBe(false);
			expect(response.headers.getSetCookie()).toEqual([]);
		}

		const { response, text, handled } = await ask(
			{ ...options, surface: 'web' },
			caller,
			'text/html',
		);

		expect(handled).toBe(false);
		expect(response.status).toBe(page ? 302 : status);
		expect(response.headers.get('location')).toBe(page?.to ?? null);
		expect(response.headers.get('cache-control')).toContain('no-store');
		expect(response.headers.getSetCookie()).toEqual(
			page?.remembers
				? [expect.stringContaining('intended=%2Freports%3Fpage%3D2; Path=/; HttpOnly;')]
				: [],
		);

		if (!page) {
			expect(response.headers.get('content-type')).toStartWith('text/html');
			expect(text).toContain(error);
		}
	});
}

const served: [caller: string, HttpRouteOptions][] = [
	['member', { auth: 'required' }],
	['unverified member', { auth: 'required' }],
	['owner of another workspace', { auth: 'account' }],
	['member', { auth: 'verified' }],
	['owner', ability],
	['owner', policy],
	['member', tokenAbility],
	['token with the ability', ability],
	['token with the ability', tokenAbility],
];

test.each(served)('%s is served under %j', async (caller, options) => {
	for (const surface of ['api', 'web'] as const) {
		const { response, handled } = await ask({ ...options, surface }, caller, 'text/html');

		expect([surface, handled, response.status]).toEqual([surface, true, 200]);
	}
});
