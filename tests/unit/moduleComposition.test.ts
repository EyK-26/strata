/**
 * Self-contained modules: a module declares its own models and ability grants, and every
 * declaration is validated at discovery and owned once across the application and its modules.
 */
import { describe, expect, test } from 'bun:test';

import type { AppModule } from '@getstrata/bootstrap/contracts';
import { discover } from '@getstrata/bootstrap/discovery';
import { resolveAbilitiesForRole } from '@getstrata/core/auth/abilityCatalog';
import { defineModel, field } from '@getstrata/core/database/model';

import {
	composeModuleAbilities,
	composeModuleModels,
	withModuleAbilities,
} from '../../src/bootstrap/moduleComposition';

class First extends defineModel({ table: 'firsts', fields: { id: field.number() } }) {}

class Second extends defineModel({ table: 'seconds', fields: { id: field.number() } }) {}

const registered = async (modules: readonly AppModule[]) =>
	(await discover('modules', '.', { register: { modules } })).map(({ value }) => value);

describe('module declarations at discovery', () => {
	test('accept models and abilities', async () => {
		const abilities = {
			admin: ['notes:delete'],
			member: [],
			workspace: { admin: ['notes:archive'], owner: [] },
		};

		const [module] = await registered([{ name: 'notes', models: [First], abilities }]);

		expect(module?.models).toEqual([First]);
		expect(module?.abilities).toEqual(abilities);
	});

	test.each([
		['jobs that are not a list', { jobs: {} }, 'Invalid jobs at notes'],
		['listeners that are not a list', { listeners: () => [] }, 'Invalid listeners at notes'],
		['commands that are not a list', { commands: {} }, 'Invalid commands at notes'],
		['models that are not a list', { models: First }, 'Invalid models at notes'],
		['abilities that are a list', { abilities: ['notes:list'] }, 'Invalid abilities at'],
		['null abilities', { abilities: null }, 'Invalid abilities at'],
		['string abilities', { abilities: 'notes:list' }, 'Invalid abilities at'],
		[
			'an unknown role',
			{ abilities: { owner: ['notes:list'] } },
			'"owner" is not admin, member or workspace',
		],
		['a role without a list', { abilities: { member: 'notes:list' } }, 'member must list'],
		['the wildcard', { abilities: { admin: ['*'] } }, 'admin must list individual ability names'],
		['an empty name', { abilities: { admin: [''] } }, 'admin must list individual ability names'],
		['a name with a space', { abilities: { member: ['notes list'] } }, 'member must list'],
		['a name over 100 characters', { abilities: { member: ['n'.repeat(101)] } }, 'member must'],
		['a non-string name', { abilities: { member: [7] } }, 'member must list'],
		[
			'workspace abilities that are a list',
			{ abilities: { workspace: ['notes:list'] } },
			'workspace must map workspace roles to ability names',
		],
		[
			'null workspace abilities',
			{ abilities: { workspace: null } },
			'workspace must map workspace roles to ability names',
		],
		[
			'a workspace member grant',
			{ abilities: { workspace: { member: ['notes:list'] } } },
			'workspace "member" is not admin or owner; a module\'s member abilities already reach every workspace role',
		],
		[
			'an unknown workspace role',
			{ abilities: { workspace: { editor: ['notes:list'] } } },
			'workspace "editor" is not admin or owner',
		],
		[
			'a workspace role without a list',
			{ abilities: { workspace: { admin: 'notes:list' } } },
			'workspace.admin must list individual ability names',
		],
		[
			'a workspace wildcard',
			{ abilities: { workspace: { owner: ['*'] } } },
			'workspace.owner must list individual ability names',
		],
	] as const)('refuse %s', async (_label, declaration, message) => {
		await expect(registered([{ name: 'notes', ...declaration } as never])).rejects.toThrow(message);
	});
});

describe('module models', () => {
	test('follow the application models in module order, frozen', () => {
		const models = composeModuleModels([First], [{ name: 'a' }, { name: 'b', models: [Second] }]);

		expect(models).toEqual([First, Second]);
		expect(Object.isFrozen(models)).toBe(true);
	});

	test('refuse a model one module lists twice', () => {
		expect(() => composeModuleModels([], [{ name: 'a', models: [First, First] }])).toThrow(
			'Model "First" is registered by module "a" and by module "a"; register it once.',
		);
	});
});

describe('module abilities', () => {
	test('without module abilities, the application resolver is kept and not called', () => {
		let calls = 0;

		const application = (role: string) => {
			calls++;

			return resolveAbilitiesForRole(role);
		};

		const grants = composeModuleAbilities([{ name: 'a' }], application, 'rls');

		expect(grants).toEqual({
			admin: [],
			member: [],
			workspace: { admin: [], owner: [] },
			adminByModule: [],
		});
		expect(withModuleAbilities(application, grants)).toBe(application);
		expect(calls).toBe(0);
	});

	test("give members the application's resource() abilities that nobody else declares", () => {
		const grants = composeModuleAbilities(
			[{ name: 'a', abilities: { admin: ['notes:delete'] } }],
			(role) => (role === 'member' ? ['notes:view'] : []),
			'none',
			['notes:list', 'notes:list', 'notes:view', 'notes:delete'],
		);

		expect(grants.member).toEqual(['notes:list']);
		expect(grants.admin).toEqual(['notes:delete']);
	});

	test('refuse an ability one module lists twice, in one role or across roles', () => {
		for (const abilities of [
			{ member: ['notes:list', 'notes:list'] },
			{ admin: ['notes:list'], member: ['notes:list'] },
			{ member: ['notes:list'], workspace: { admin: ['notes:list'] } },
			{ workspace: { admin: ['notes:list'], owner: ['notes:list'] } },
		]) {
			expect(() =>
				composeModuleAbilities([{ name: 'a', abilities }], resolveAbilitiesForRole, 'rls'),
			).toThrow('Ability "notes:list" is listed twice by module "a".');
		}
	});

	test('refuse an ability a custom application resolver already grants', () => {
		const application = (role: string) =>
			role === 'admin' ? ['reports:export'] : role === 'member' ? ['reports:view'] : [];

		for (const [ability, abilities] of [
			['reports:export', { admin: ['reports:export'] }],
			['reports:view', { admin: ['reports:view'] }],
			['reports:view', { workspace: { admin: ['reports:view'] } }],
			['reports:export', { workspace: { owner: ['reports:export'] } }],
		] as const) {
			const modules: AppModule[] = [{ name: 'reports', abilities }];

			expect(() => composeModuleAbilities(modules, application, 'rls')).toThrow(
				`Ability "${ability}" of module "reports" is already granted by the application's role abilities`,
			);
		}
	});

	test('grant member abilities to members and administrators, admin abilities to administrators', () => {
		const grants = composeModuleAbilities(
			[
				{ name: 'a', abilities: { member: ['a:list'], admin: ['a:delete'] } },
				{ name: 'b', abilities: { member: ['b:list'] } },
			],
			() => [],
			'none',
		);

		const resolve = withModuleAbilities((role) => [`${role}:own`], grants);

		expect(resolve('member')).toEqual(['member:own', 'a:list', 'b:list']);
		expect(resolve('admin')).toEqual(['admin:own', 'a:list', 'b:list', 'a:delete']);
		expect(resolve('guest')).toEqual(['guest:own']);
		expect(Object.isFrozen(grants.admin) && Object.isFrozen(grants.member)).toBe(true);
	});
});

describe('module workspace abilities', () => {
	test('reach the named workspace role and the roles above it, never the account roles', () => {
		const grants = composeModuleAbilities(
			[
				{ name: 'a', abilities: { member: ['a:list'], workspace: { admin: ['a:delete'] } } },
				{ name: 'b', abilities: { workspace: { owner: ['b:transfer'], admin: ['b:archive'] } } },
			],
			() => [],
			'rls',
		);

		expect(grants.workspace).toEqual({
			admin: ['a:delete', 'b:archive'],
			owner: ['a:delete', 'b:archive', 'b:transfer'],
		});
		expect(Object.isFrozen(grants.workspace)).toBe(true);
		expect(Object.isFrozen(grants.workspace.admin) && Object.isFrozen(grants.workspace.owner)).toBe(
			true,
		);

		const resolve = withModuleAbilities(() => [], grants);

		expect(resolve('member')).toEqual(['a:list']);
		expect(resolve('admin')).toEqual(['a:list']);
	});

	test('refuse an ability two modules declare, one for a workspace role', () => {
		expect(() =>
			composeModuleAbilities(
				[
					{ name: 'a', abilities: { member: ['shared:list'] } },
					{ name: 'b', abilities: { workspace: { admin: ['shared:list'] } } },
				],
				() => [],
				'rls',
			),
		).toThrow(
			'Ability "shared:list" is declared by module "a" and by module "b"; declare it in one place.',
		);
	});

	test('are refused in an application without workspaces, even when empty', () => {
		for (const workspace of [{ admin: ['a:delete'] }, { owner: [] }, {}]) {
			expect(() =>
				composeModuleAbilities([{ name: 'a', abilities: { workspace } }], () => [], 'none'),
			).toThrow(
				'Module "a" grants workspace abilities, but the application\'s tenancy is none; workspace roles exist only in RLS applications.',
			);
		}

		// The account-role grants of the same application are unaffected.
		expect(
			composeModuleAbilities([{ name: 'a', abilities: { admin: ['a:delete'] } }], () => [], 'none')
				.admin,
		).toEqual(['a:delete']);
	});
});

describe('module platform admin grants', () => {
	test('are kept by module, in declaration order, for account services to judge', () => {
		const grants = composeModuleAbilities(
			[
				{ name: 'a', abilities: { admin: ['a:delete', 'a:purge'], member: ['a:list'] } },
				{ name: 'b', abilities: { member: ['b:list'], admin: [] } },
				{ name: 'c', abilities: { workspace: { admin: ['c:archive'] } } },
				{ name: 'd', abilities: { admin: ['d:export'] } },
			],
			() => [],
			'rls',
		);

		// Only modules with admin grants are listed; an empty list grants nothing to refuse.
		expect(grants.adminByModule).toEqual([
			{ module: 'a', abilities: ['a:delete', 'a:purge'] },
			{ module: 'd', abilities: ['d:export'] },
		]);
		expect(Object.isFrozen(grants.adminByModule)).toBe(true);
		expect(grants.adminByModule.every((grant) => Object.isFrozen(grant.abilities))).toBe(true);
		// The admin role still receives them where they take effect.
		expect(grants.admin).toEqual(['a:delete', 'a:purge', 'd:export']);
	});
});
